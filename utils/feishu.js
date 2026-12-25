const axios = require('axios');

async function getTenantAccessToken(appId, appSecret) {
  const response = await axios.post(
    'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
    { app_id: appId, app_secret: appSecret }
  );
  if (response.data.code !== 0) {
    throw new Error(`获取飞书token失败: ${response.data.msg}`);
  }
  return response.data.tenant_access_token;
}

async function sendCard(token, chatId, card) {
  const response = await axios.post(
    'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id',
    { receive_id: chatId, msg_type: 'interactive', content: JSON.stringify(card) },
    { headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' } }
  );
  return response.data;
}

// 单条飞书消息的安全长度上限（保守值，避免 400 超长错误）
const MAX_MSG_CHARS = 3000;

/**
 * 构建一个平台的文本行（行级拆分基础）
 */
function buildPlatformLines(platformName, result) {
  const lines = [];

  if (result.error) {
    lines.push(`**⚠️ ${platformName}**`);
    lines.push(`**获取失败**\n${result.error}`);
    return lines;
  }

  if (result.noBaseline) {
    lines.push(`**📊 ${platformName}**`);
    lines.push(`⚠️ 昨日基线数据缺失，本次无法对比增量（今日共 ${result.totalToday} 个商家，已保存，明天恢复对比）`);
    return lines;
  }

  lines.push(`**📊 ${platformName}**`);

  if (result.new.length > 0) {
    lines.push(`**今日新增 (${result.new.length}个)**`);
    for (const b of result.new) {
      let line = `- ${b.name}`;
      // 补充平台已有的基础信息
      if (b.avgCommission > 0) line += ` | 佣金${b.avgCommission}%`;
      else if (b.avg_commission > 0) line += ` | 佣金${b.avg_commission}%`;
      if (b.activeProductCount > 0) line += ` | 产品${b.activeProductCount}`;
      else if (b.active_products_count > 0) line += ` | 产品${b.active_products_count}`;
      // 品牌词搜索量/CPC（Google Ads Keyword Planner 数据，配置凭据后才有）
      const km = b.keywordMetrics;
      if (km) {
        line += km.searches > 0 ? ` | 搜索量${km.searches.toLocaleString('en-US')}` : ' | 搜索量–';
        line += (km.lowBid > 0 || km.highBid > 0) ? ` | CPC$${km.lowBid.toFixed(2)}~${km.highBid.toFixed(2)}` : ' | CPC–';
      }
      lines.push(line);
    }
  }

  if (result.removed.length > 0) {
    lines.push(`**今日下架 (${result.removed.length}个)**`);
    for (const b of result.removed) {
      lines.push(`- ${b.name}`);
    }
  }

  if (result.new.length === 0 && result.removed.length === 0) {
    lines.push('✅ 今日无新增/下架');
  }

  lines.push(`**总数**: ${result.totalToday} (昨日: ${result.totalYesterday})`);
  return lines;
}

/**
 * 按行拆分成多条消息的块，每块总字符数不超过 maxChars
 * 行级拆分：即使单个平台有几千个品牌，也能拆成多条消息
 */
function chunkLines(lines, maxChars) {
  const chunks = [];
  let current = [];
  let len = 0;

  for (const line of lines) {
    // 单行超长时硬截断（品牌名等不会这么长，仅防御）
    const safeLine = line.length > maxChars ? line.slice(0, maxChars - 3) + '...' : line;

    if (len + safeLine.length + 1 > maxChars && current.length > 0) {
      chunks.push(current);
      current = [];
      len = 0;
    }
    current.push(safeLine);
    len += safeLine.length + 1;
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

async function sendFeishuNotification(comparisonResults, config) {
  const { appId, appSecret, chatId } = config;

  const platformNames = {
    levanta: 'Levanta',
    partnerboost: 'PartnerBoost',
    wayward: 'Wayward',
    artemisads: 'ArtemisAds'
  };

  // 汇总所有平台的文本行
  const allLines = [];
  Object.keys(comparisonResults).forEach(platform => {
    const platformName = platformNames[platform] || platform;
    allLines.push(...buildPlatformLines(platformName, comparisonResults[platform]));
  });

  // 行级拆分为多条消息
  const messageChunks = chunkLines(allLines, MAX_MSG_CHARS);
  console.log(`飞书消息拆分: 共 ${allLines.length} 行，${messageChunks.length} 条消息`);

  const token = await getTenantAccessToken(appId, appSecret);
  const dateStr = new Date().toLocaleDateString('zh-CN');
  const total = messageChunks.length;

  for (let i = 0; i < total; i++) {
    const header = total > 1
      ? `📦 商家上新对比日报 - ${dateStr} (${i + 1}/${total})`
      : `📦 商家上新对比日报 - ${dateStr}`;

    const card = {
      config: { wide_screen_mode: true, enable_forward: true },
      header: { title: { tag: 'plain_text', content: header } },
      elements: [{
        tag: 'div',
        text: { tag: 'lark_md', content: messageChunks[i].join('\n') }
      }]
    };

    // 发送失败重试 1 次
    let lastError = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await sendCard(token, chatId, card);
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        if (attempt < 2) {
          console.log(`飞书消息 (${i + 1}/${total}) 发送失败，重试: ${error.message}`);
          await new Promise(r => setTimeout(r, 1000));
        }
      }
    }
    if (lastError) {
      console.error(`飞书通知发送失败 (${i + 1}/${total}):`, lastError.message);
      throw lastError;
    }

    // 多条消息之间稍微间隔，避免频率限制
    if (i < total - 1) {
      await new Promise(r => setTimeout(r, 500));
    }
  }

  console.log(`飞书通知全部发送成功（共 ${total} 条）`);
}

module.exports = { sendFeishuNotification };
