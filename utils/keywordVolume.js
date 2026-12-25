const axios = require('axios');

// Google Ads API 版本：按优先顺序尝试（旧版本会被官方逐步下线）
const API_VERSIONS = ['v21', 'v20', 'v19', 'v18'];
const CHUNK_SIZE = 20;          // generateKeywordIdeas 的 keywordSeed 关键词上限
const REQUEST_TIMEOUT = 30000;

/**
 * 用 refresh token 换取 access token（有效期约 1 小时，每次任务跑一次即可）
 */
async function getAccessToken(cfg) {
  const resp = await axios.post('https://oauth2.googleapis.com/token', {
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    refresh_token: cfg.refreshToken,
    grant_type: 'refresh_token'
  }, { timeout: REQUEST_TIMEOUT });
  return resp.data.access_token;
}

/**
 * 批量查询关键词在美国站的月均搜索量 + 首页出价区间（即 Keyword Planner 数据）
 *
 * @param {string[]} keywords 品牌词列表
 * @param {object} cfg Google Ads 凭据 {developerToken, customerId, loginCustomerId, clientId, clientSecret, refreshToken}
 * @returns {object} { [小写关键词]: {searches, lowBid, highBid, competition} }；查询整体失败返回 {}
 */
async function fetchKeywordMetrics(keywords, cfg) {
  if (!keywords || keywords.length === 0) return {};

  const accessToken = await getAccessToken(cfg);

  const headers = {
    'Authorization': `Bearer ${accessToken}`,
    'developer-token': cfg.developerToken,
    'Content-Type': 'application/json'
  };
  // login-customer-id：developer token 所属经理账号（MCC）编号，查询子账号时需要；去掉横杠
  if (cfg.loginCustomerId) {
    headers['login-customer-id'] = String(cfg.loginCustomerId).replace(/-/g, '');
  }

  const cid = String(cfg.customerId).replace(/-/g, '');
  const result = {};

  for (let i = 0; i < keywords.length; i += CHUNK_SIZE) {
    const chunk = keywords.slice(i, i + CHUNK_SIZE);

    const body = {
      keywordSeed: { keywords: chunk },
      geoTargetConstants: ['geoTargetConstants/2840'],   // 美国
      language: 'languageConstants/1000',                 // 英语
      keywordPlanNetwork: 'GOOGLE_SEARCH',
      pageSize: 10000
    };

    // 依次尝试各 API 版本，遇到下线（404/400）自动降级
    let data = null;
    let lastError = null;
    for (const version of API_VERSIONS) {
      const url = `https://googleads.googleapis.com/${version}/customers/${cid}/keywordPlanIdeas:generateKeywordIdeas`;
      try {
        const resp = await axios.post(url, body, { headers, timeout: REQUEST_TIMEOUT });
        data = resp.data;
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        const status = error.response && error.response.status;
        // 仅版本下线类错误才降级重试，鉴权/权限错误直接结束
        if (status !== 404 && status !== 400) break;
      }
    }

    if (lastError || !data) {
      const detail = (lastError.response && lastError.response.data && lastError.response.data.error && lastError.response.data.error.message) || (lastError && lastError.message) || '未知错误';
      console.error(`关键词查询失败 (${chunk[0]} 等${chunk.length}个): ${detail}`);
      continue; // 单批失败不影响其它批次
    }

    // 解析结果：只保留与品牌词精确匹配的条目
    for (const r of data.results || []) {
      const idea = r.keywordIdea || {};
      const text = idea.text || r.text || '';
      const m = idea.keywordIdeaMetrics || r.keywordIdeaMetrics;
      if (!text || !m) continue;
      result[text.toLowerCase()] = {
        searches: Number(m.avgMonthlySearches) || 0,
        lowBid: (Number(m.lowTopOfPageBidMicros) || 0) / 1e6,
        highBid: (Number(m.highTopOfPageBidMicros) || 0) / 1e6,
        competition: m.competition || ''
      };
    }

    await new Promise(r => setTimeout(r, 300)); // 轻微限速
  }

  return result;
}

module.exports = { fetchKeywordMetrics };
