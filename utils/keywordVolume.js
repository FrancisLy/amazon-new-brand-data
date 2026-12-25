const axios = require('axios');
const crypto = require('crypto');

// Google Ads API 版本：按优先顺序尝试（旧版本会被官方逐步下线）
const API_VERSIONS = ['v26', 'v25', 'v24', 'v23', 'v22', 'v21'];
const CHUNK_SIZE = 20;          // generateKeywordIdeas 的 keywordSeed 关键词上限
const REQUEST_TIMEOUT = 30000;

/**
 * base64url 编码
 */
function b64url(str) {
  return Buffer.from(str).toString('base64url');
}

/**
 * 服务账号 JWT 自签换取 access token（无需 refresh token）
 */
async function getTokenFromServiceAccount(sa) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/adwords',
    aud: sa.token_uri || 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600
  }));
  const input = `${header}.${claims}`;
  const signature = b64url(crypto.createSign('RSA-SHA256').update(input).sign(sa.private_key));
  const assertion = `${input}.${signature}`;

  const resp = await axios.post(
    sa.token_uri || 'https://oauth2.googleapis.com/token',
    new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion
    }).toString(),
    {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      timeout: REQUEST_TIMEOUT
    }
  );
  return resp.data.access_token;
}

/**
 * OAuth refresh token 换取 access token（备用方式）
 */
async function getTokenFromRefreshToken(cfg) {
  const resp = await axios.post('https://oauth2.googleapis.com/token', {
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    refresh_token: cfg.refreshToken,
    grant_type: 'refresh_token'
  }, { timeout: REQUEST_TIMEOUT });
  return resp.data.access_token;
}

/**
 * 获取 access token：优先服务账号，其次 OAuth refresh token
 */
async function getAccessToken(cfg) {
  if (cfg.serviceAccountJson) {
    const sa = typeof cfg.serviceAccountJson === 'string'
      ? JSON.parse(cfg.serviceAccountJson)
      : cfg.serviceAccountJson;
    return getTokenFromServiceAccount(sa);
  }
  return getTokenFromRefreshToken(cfg);
}

/**
 * 构造请求头。注意：2026-09 起 developer token 已废弃（权限绑定 GCP 项目），不再传递
 */
function buildHeaders(accessToken, cfg) {
  const headers = {
    'Authorization': `Bearer ${accessToken}`,
    'Content-Type': 'application/json'
  };
  // login-customer-id：通过 MCC 经理账号访问子账号时需要；去掉横杠
  if (cfg.loginCustomerId) {
    headers['login-customer-id'] = String(cfg.loginCustomerId).replace(/-/g, '');
  }
  return headers;
}

/**
 * 生成请求 URL 候选：各版本 × 两种路径写法
 */
function urlCandidates(cid) {
  const urls = [];
  for (const version of API_VERSIONS) {
    urls.push(`https://googleads.googleapis.com/${version}/customers/${cid}/keywordPlanIdeas:generateKeywordIdeas`);
    urls.push(`https://googleads.googleapis.com/${version}/customers/${cid}:generateKeywordIdeas`);
  }
  return urls;
}

/**
 * 列出当前凭据可访问的 Google Ads 客户账号（用于诊断配置）
 */
async function listAccessibleCustomers(cfg) {
  const accessToken = await getAccessToken(cfg);
  const headers = { 'Authorization': `Bearer ${accessToken}` };

  for (const version of API_VERSIONS) {
    const url = `https://googleads.googleapis.com/${version}/customers:listAccessibleCustomers`;
    try {
      const resp = await axios.get(url, { headers, timeout: REQUEST_TIMEOUT });
      return (resp.data.resourceNames || []).map(r => r.replace('customers/', ''));
    } catch (error) {
      const status = error.response && error.response.status;
      if (status !== 404 && status !== 400) throw error;
    }
  }
  return [];
}

/**
 * 批量查询关键词在美国站的月均搜索量 + 首页出价区间（即 Keyword Planner 数据）
 *
 * @param {string[]} keywords 品牌词列表
 * @param {object} cfg {serviceAccountJson, customerId, loginCustomerId, clientId, clientSecret, refreshToken}
 * @returns {object} { [小写关键词]: {searches, lowBid, highBid, competition} }；查询整体失败返回 {}
 */
async function fetchKeywordMetrics(keywords, cfg) {
  if (!keywords || keywords.length === 0) return {};

  const accessToken = await getAccessToken(cfg);
  const headers = buildHeaders(accessToken, cfg);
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

    // 依次尝试各 API 版本与路径写法，404/400 自动降级
    let data = null;
    let lastError = null;
    for (const url of urlCandidates(cid)) {
      try {
        const resp = await axios.post(url, body, { headers, timeout: REQUEST_TIMEOUT });
        data = resp.data;
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        const status = error.response && error.response.status;
        // 仅版本/路径不存在类错误才降级重试，鉴权/权限错误直接结束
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

module.exports = { fetchKeywordMetrics, listAccessibleCustomers };
