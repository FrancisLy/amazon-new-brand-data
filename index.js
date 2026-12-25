require('dotenv').config();

const fs = require('fs');
const path = require('path');
const schedule = require('node-schedule');
const { fetchLevantaBrands } = require('./fetchers/levanta');
const { fetchPartnerBoostBrands } = require('./fetchers/partnerboost');
const { fetchWaywardBrands } = require('./fetchers/wayward');
const { fetchArtemisAdsBrands } = require('./fetchers/artemisads');
const { saveBrands, loadBrands, getYesterdayDate, getDateString, compareBrands, cleanupOldHistory } = require('./utils/storage');
const { sendFeishuNotification } = require('./utils/feishu');
const { fetchKeywordMetrics, listAccessibleCustomers } = require('./utils/keywordVolume');

const LEVANTA_API_KEY = process.env.LEVANTA_API_KEY;
const PARTNERBOOST_API_KEY = process.env.PARTNERBOOST_API_KEY;
const PARTNERBOOST_BIDS = process.env.PARTNERBOOST_BIDS;
const WAYWARD_API_KEY = process.env.WAYWARD_API_KEY;
const ARTEMISADS_API_KEY = process.env.ARTEMISADS_API_KEY;
const FEISHU_APP_ID = process.env.FEISHU_APP_ID;
const FEISHU_APP_SECRET = process.env.FEISHU_APP_SECRET;
const FEISHU_CHAT_ID = process.env.FEISHU_CHAT_ID;

// 清理品牌名：去掉 ArtemisAds 名称里的 [amazon.com] 等 marketplace 后缀
function cleanBrandName(name) {
  return (name || '').replace(/\s*\[amazon\.[a-z.]+\]\s*$/i, '').trim();
}

async function runDailyTask() {
  // 防重复推送：只有当日成功推送过（成功标记存在）才跳过
  // 用途：主备双 cron 兑底场景下避免同一天重复推送；发送失败不写标记，备任务仍会重试
  // FORCE_RUN=true（手动触发时勾选 force）可绕过守卫，用于验证
  const todayStr = getDateString();
  const successMarker = path.join(__dirname, 'data', `.success_${todayStr}.json`);
  if (fs.existsSync(successMarker) && process.env.FORCE_RUN !== 'true') {
    console.log(`今日(${todayStr})已成功推送过，跳过本次执行`);
    return;
  }

  console.log('========== 开始执行每日商家对比任务 ==========');
  const startTime = new Date();
  console.log(`开始时间: ${startTime.toLocaleString('zh-CN')}`);

  const yesterdayDate = getYesterdayDate();
  const comparisonResults = {};

  try {
    // 各平台并行获取，互不阻塞
    const platforms = [
      { key: 'levanta', fetch: () => fetchLevantaBrands(LEVANTA_API_KEY) },
      { key: 'partnerboost', fetch: () => fetchPartnerBoostBrands(PARTNERBOOST_API_KEY) },
      { key: 'wayward', fetch: () => fetchWaywardBrands(WAYWARD_API_KEY) },
      { key: 'artemisads', fetch: () => fetchArtemisAdsBrands(ARTEMISADS_API_KEY) }
    ];

    const settled = await Promise.allSettled(platforms.map(p => p.fetch()));

    for (let i = 0; i < platforms.length; i++) {
      const p = platforms[i];
      const result = settled[i];

      if (result.status === 'fulfilled') {
        const todayBrands = result.value;
        const yesterdayBrands = await loadBrands(p.key, yesterdayDate);

        if (yesterdayBrands === null) {
          // 昨日基线数据缺失：不把全部商家当作新增（会导致消息超长）
          comparisonResults[p.key] = {
            new: [], removed: [],
            totalToday: todayBrands.length, totalYesterday: 0,
            noBaseline: true
          };
        } else {
          comparisonResults[p.key] = compareBrands(todayBrands, yesterdayBrands);
        }

        // 无论如何都保存今日数据，保证明天可正常对比
        await saveBrands(p.key, todayBrands);
      } else {
        console.error(`${p.key} 获取失败，跳过: ${result.reason && result.reason.message}`);
        comparisonResults[p.key] = {
          new: [], removed: [],
          totalToday: 0, totalYesterday: 0,
          error: result.reason && result.reason.message || String(result.reason)
        };
      }
    }

    // === 品牌词搜索量/CPC（Google Ads API，即 Keyword Planner 数据源） ===
    // 凭据未配置时自动跳过，不影响主流程
    // 支持两种认证：服务账号（GOOGLE_ADS_SERVICE_ACCOUNT_JSON）或 OAuth refresh token
    const googleAdsCfg = {
      serviceAccountJson: process.env.GOOGLE_ADS_SERVICE_ACCOUNT_JSON,
      customerId: process.env.GOOGLE_ADS_CUSTOMER_ID,
      loginCustomerId: process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID,
      clientId: process.env.GOOGLE_ADS_CLIENT_ID,
      clientSecret: process.env.GOOGLE_ADS_CLIENT_SECRET,
      refreshToken: process.env.GOOGLE_ADS_REFRESH_TOKEN
    };
    const hasServiceAccount = !!googleAdsCfg.serviceAccountJson;
    const hasOAuthCreds = !!(googleAdsCfg.clientId && googleAdsCfg.clientSecret && googleAdsCfg.refreshToken);

    if (hasServiceAccount && !googleAdsCfg.customerId) {
      // 诊断模式：配置了服务账号但没填客户 ID，列出该账号可访问的 Ads 账号，方便补配
      console.log('\n[Google Ads 诊断] 已配置服务账号，但缺少 GOOGLE_ADS_CUSTOMER_ID，查询可访问账号...');
      try {
        const customers = await listAccessibleCustomers(googleAdsCfg);
        if (customers.length > 0) {
          console.log(`[Google Ads 诊断] 服务账号可访问的 Ads 客户账号：${customers.join(', ')}。请把对应编号填入 GOOGLE_ADS_CUSTOMER_ID secret`);
        } else {
          console.log('[Google Ads 诊断] 服务账号当前无法访问任何 Ads 客户账号（可能需要改用 OAuth 授权或在 Ads 后台关联该服务账号邮箱）');
        }
      } catch (e) {
        console.error(`[Google Ads 诊断] 失败: ${e.message}`);
      }
    } else if ((hasServiceAccount || hasOAuthCreds) && googleAdsCfg.customerId) {
      // 收集所有平台新增品牌的品牌词（去掉 ArtemisAds 的 [amazon.com] 后缀），去重
      const brandNames = new Set();
      for (const key of Object.keys(comparisonResults)) {
        for (const b of comparisonResults[key].new || []) {
          const name = cleanBrandName(b.name);
          if (name) brandNames.add(name);
        }
      }
      if (brandNames.size > 0) {
        console.log(`\n查询 ${brandNames.size} 个品牌词的搜索量/CPC...`);
        try {
          const metrics = await fetchKeywordMetrics([...brandNames], googleAdsCfg);
          console.log(`关键词数据获取完成：${Object.keys(metrics).length} 个有数据`);
          // 把数据挂到对应品牌对象上（此时数据文件已保存，不会写入快照）
          for (const key of Object.keys(comparisonResults)) {
            for (const b of comparisonResults[key].new || []) {
              const name = cleanBrandName(b.name);
              const m = name && metrics[name.toLowerCase()];
              if (m) b.keywordMetrics = m;
            }
          }
        } catch (e) {
          console.error(`品牌词查询失败（不影响主流程）: ${e.message}`);
        }
      }
    } else {
      console.log('\nGOOGLE_ADS_* 未配置，跳过品牌词搜索量查询');
    }

    console.log('\n=== 比对结果 ===');
    console.log('Levanta:', JSON.stringify(comparisonResults.levanta));
    console.log('PartnerBoost:', JSON.stringify(comparisonResults.partnerboost));
    console.log('Wayward:', JSON.stringify(comparisonResults.wayward));
    console.log('ArtemisAds:', JSON.stringify(comparisonResults.artemisads));

    await sendFeishuNotification(comparisonResults, {
      appId: FEISHU_APP_ID,
      appSecret: FEISHU_APP_SECRET,
      chatId: FEISHU_CHAT_ID
    });

    // 写入当日推送成功标记（随 data/ 一起提交回仓库，供同日后续触发的任务判断去重）
    try {
      await fs.promises.mkdir(path.join(__dirname, 'data'), { recursive: true });
      fs.writeFileSync(successMarker, JSON.stringify({ date: todayStr, sentAt: new Date().toISOString() }));
      console.log(`已写入当日成功标记: ${successMarker}`);
    } catch (e) {
      console.error('写入成功标记失败:', e.message);
    }

    // 清理超过 7 天的历史数据
    await cleanupOldHistory();

    const endTime = new Date();
    const duration = (endTime - startTime) / 1000;
    console.log(`\n结束时间: ${endTime.toLocaleString('zh-CN')}`);
    console.log(`耗时: ${duration.toFixed(2)}秒`);
    console.log('========== 每日商家对比任务执行完成 ==========');

  } catch (error) {
    console.error('每日商家对比任务执行失败:', error.message);
    throw error;
  }
}

function main() {
  console.log('商家上新对比服务已启动');
  console.log('定时任务: 每天北京时间 08:00 自动执行');
  console.log('服务将持续在后台运行，无需手动干预');

  const job = schedule.scheduleJob({ hour: 8, minute: 0, tz: 'Asia/Shanghai' }, () => {
    console.log(`\n[${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}] 定时触发`);
    runDailyTask().catch(console.error);
  });

  process.on('SIGINT', () => {
    console.log('\n服务正在关闭...');
    job.cancel();
    process.exit(0);
  });
}

module.exports = { runDailyTask };

// 直接运行时启动定时服务；被 require 时只暴露 runDailyTask
if (require.main === module) {
  main();
}
