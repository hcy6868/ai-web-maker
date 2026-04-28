const express = require("express");
const fs = require("fs");
const path = require("path");
const OpenAI = require("openai");
const AdmZip = require("adm-zip");
require("dotenv").config({ path: path.join(__dirname, ".env") });

const app = express();
const PORT = process.env.PORT || 3000;
const OUTPUT_DIR = path.join(__dirname, "outputs");
const SEARCH_RESULT_LIMIT = 5;
const SEARCH_MERGED_LIMIT = 8;
const SEARCH_TIMEOUT_MS = 8000;
const SEARCH_CACHE_TTL_MS = 10 * 60 * 1000;
const SEARCH_TIERS = ["week", "year"];
const searchCache = new Map();
const inFlightSearches = new Map();

const MODEL_OPTIONS = {
  "deepseek-chat": {
    label: "快速模式",
    temperature: 0.8
  },
  "deepseek-reasoner": {
    label: "思考模式"
  },
  "deepseek-v4-pro": {
    label: "研究模式"
  }
};

const FRESHNESS_OPTIONS = {
  day: {
    label: "最近 24 小时",
    brave: "pd",
    serperTbs: "qdr:d"
  },
  week: {
    label: "最近 7 天",
    brave: "pw",
    serperTbs: "qdr:w"
  },
  month: {
    label: "最近 30 天",
    brave: "pm",
    serperTbs: "qdr:m"
  },
  year: {
    label: "最近一年",
    brave: "py",
    serperTbs: "qdr:y"
  },
  any: {
    label: "不限时间",
    brave: null,
    serperTbs: null
  }
};

const client = new OpenAI({
  apiKey: process.env.DEEPSEEK_API_KEY,
  baseURL: "https://api.deepseek.com"
});

app.use(express.json({ limit: "10mb" }));
app.use(express.static("public"));
app.use("/outputs", express.static("outputs"));

if (!fs.existsSync(OUTPUT_DIR)) {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
}

function cleanHtml(text) {
  return text
    .replace(/```html/gi, "")
    .replace(/```/g, "")
    .trim();
}

function getFreshnessOption(value) {
  return FRESHNESS_OPTIONS[value] || FRESHNESS_OPTIONS.week;
}

function buildFreshQuery(query, freshness) {
  const today = new Date().toISOString().slice(0, 10);
  return freshness === "any" ? query : `${query} 最新 ${today}`;
}

function normalizeSearchResults(results) {
  return results
    .filter((item) => item && (item.title || item.description || item.url))
    .slice(0, SEARCH_RESULT_LIMIT)
    .map((item, index) => ({
      index: index + 1,
      title: item.title || "无标题",
      url: item.url || "",
      description: item.description || "",
      publishedDate: item.publishedDate || item.age || item.date || ""
    }));
}

function tagResults(results, freshness) {
  const freshnessOption = getFreshnessOption(freshness);

  return results.map((item) => ({
    ...item,
    freshness,
    freshnessLabel: freshnessOption.label
  }));
}

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = SEARCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal
    });
    const text = await response.text();
    const data = text ? JSON.parse(text) : {};
    return { response, data };
  } finally {
    clearTimeout(timer);
  }
}

async function searchWithBrave(query, freshness) {
  const apiKey = process.env.BRAVE_SEARCH_API_KEY;

  if (!apiKey) {
    return null;
  }

  const url = new URL("https://api.search.brave.com/res/v1/web/search");
  url.searchParams.set("q", query);
  url.searchParams.set("count", String(SEARCH_RESULT_LIMIT));
  url.searchParams.set("country", "CN");
  url.searchParams.set("search_lang", "zh-hans");
  url.searchParams.set("text_decorations", "false");
  url.searchParams.set("safesearch", "moderate");

  const freshnessOption = getFreshnessOption(freshness);
  if (freshnessOption.brave) {
    url.searchParams.set("freshness", freshnessOption.brave);
  }

  const { response, data } = await fetchJsonWithTimeout(url, {
    headers: {
      Accept: "application/json",
      "Accept-Encoding": "gzip",
      "X-Subscription-Token": apiKey
    }
  });

  if (!response.ok) {
    throw new Error(data?.error?.message || "Brave Search 搜索失败");
  }

  return normalizeSearchResults(data.web?.results || []);
}

async function searchWithSerper(query, freshness) {
  const apiKey = process.env.SERPER_API_KEY;

  if (!apiKey) {
    return null;
  }

  const freshnessOption = getFreshnessOption(freshness);
  const body = {
    q: query,
    gl: "cn",
    hl: "zh-cn",
    num: SEARCH_RESULT_LIMIT
  };

  if (freshnessOption.serperTbs) {
    body.tbs = freshnessOption.serperTbs;
  }

  const { response, data } = await fetchJsonWithTimeout("https://google.serper.dev/search", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-API-KEY": apiKey
    },
    body: JSON.stringify(body)
  });

  if (!response.ok) {
    throw new Error(data?.message || "Serper 搜索失败");
  }

  return normalizeSearchResults(
    (data.organic || []).map((item) => ({
      title: item.title,
      url: item.link,
      description: item.snippet,
      date: item.date
    }))
  );
}

async function searchWeb(query, freshness = "week") {
  const trimmedQuery = buildFreshQuery(query.trim(), freshness);

  if (!trimmedQuery) {
    return [];
  }

  const cacheKey = `${freshness}:${trimmedQuery}`;
  const cached = searchCache.get(cacheKey);

  if (cached && Date.now() - cached.createdAt < SEARCH_CACHE_TTL_MS) {
    return cached.results;
  }

  if (inFlightSearches.has(cacheKey)) {
    return inFlightSearches.get(cacheKey);
  }

  const searchPromise = (async () => {
    const braveResults = await searchWithBrave(trimmedQuery, freshness);
    if (braveResults) {
      searchCache.set(cacheKey, { createdAt: Date.now(), results: braveResults });
      return braveResults;
    }

    const serperResults = await searchWithSerper(trimmedQuery, freshness);
    if (serperResults) {
      searchCache.set(cacheKey, { createdAt: Date.now(), results: serperResults });
      return serperResults;
    }

    throw new Error("缺少搜索服务 Key。请在 .env 中配置 BRAVE_SEARCH_API_KEY 或 SERPER_API_KEY。");
  })().finally(() => {
    inFlightSearches.delete(cacheKey);
  });

  inFlightSearches.set(cacheKey, searchPromise);
  return searchPromise;
}

function mergeSearchResults(resultGroups, limit = SEARCH_MERGED_LIMIT) {
  const seen = new Set();
  const merged = [];

  for (const group of resultGroups) {
    for (const item of group) {
      const normalizedTitle = (item.title || "").replace(/\s+/g, "").toLowerCase();
      const keys = [item.url, normalizedTitle].filter(Boolean);

      if (!keys.length || keys.some((key) => seen.has(key))) {
        continue;
      }

      keys.forEach((key) => seen.add(key));
      merged.push({
        ...item,
        index: merged.length + 1
      });

      if (merged.length >= limit) {
        return merged;
      }
    }
  }

  return merged;
}

async function searchWebLayered(query) {
  const settled = await Promise.all(
    SEARCH_TIERS.map(async (freshness) => {
      try {
        const results = await searchWeb(query, freshness);
        return {
          results: tagResults(results, freshness),
          error: ""
        };
      } catch (error) {
        return {
          results: [],
          error: `${getFreshnessOption(freshness).label}：${error.message}`
        };
      }
    })
  );

  const tierResults = settled.map((item) => item.results);
  const errors = settled.map((item) => item.error).filter(Boolean);
  const merged = mergeSearchResults(tierResults);

  if (!merged.length && errors.length) {
    throw new Error(errors.join("；"));
  }

  return {
    results: merged,
    errors
  };
}

function buildSearchContext(results) {
  if (!results.length) {
    return "未搜索到可用资料。";
  }

  return results
    .map((item) => {
      return [
        `资料 ${item.index}`,
        item.freshnessLabel ? `搜索范围：${item.freshnessLabel}` : "",
        `标题：${item.title}`,
        item.url ? `链接：${item.url}` : "",
        item.publishedDate ? `搜索结果日期：${item.publishedDate}` : "",
        item.description ? `摘要：${item.description}` : ""
      ]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n\n");
}

app.post("/generate", async (req, res) => {
  try {
    const userPrompt = req.body.prompt;
    const selectedModel = req.body.model || "deepseek-chat";
    const useWebSearch = req.body.webSearch === true;
    const today = new Date().toISOString().slice(0, 10);
    const allowedModels = Object.keys(MODEL_OPTIONS);

    if (!allowedModels.includes(selectedModel)) {
      return res.status(400).json({ error: "不支持这个模型。" });
    }

    if (!userPrompt || !userPrompt.trim()) {
      return res.status(400).json({ error: "你还没输入需求。" });
    }

    let searchResults = [];
    let searchContext = "";
    let searchError = "";

    if (useWebSearch) {
      try {
        const layeredSearch = await searchWebLayered(userPrompt);
        searchResults = layeredSearch.results;
        searchError = layeredSearch.errors.join("；");
        searchContext = buildSearchContext(searchResults);
      } catch (error) {
        searchError = error.message || "联网搜索超时，已跳过资料注入。";
        searchContext = `联网搜索失败：${searchError}`;
      }
    }

    const systemPrompt = `
你是一个高级前端网页生成器。用户会描述想要的网站，你只输出完整 HTML 文件代码。
硬性要求：
1. 只输出 HTML 代码，不要解释。
2. 不要 Markdown，不要代码块符号。
3. 必须是单文件 HTML。
4. CSS 和 JS 都写在 HTML 里。
5. 页面要美观，有现代感。
6. 尽量包含动画、按钮、卡片、交互效果。
7. 不要使用外部图片链接。
8. 不要生成危险代码。
9. 如果提供了联网资料，必须优先使用联网资料，不要用过时记忆替代。
10. 对新闻、榜单、价格、政策、人物、产品、赛事等时效性内容，在页面文案中体现资料来源或更新时间。
11. 当前日期是 ${today}。任何“最新、今天、最近、当前”等表述都必须以这个日期和联网资料为准。
`;

    const messages = [{ role: "system", content: systemPrompt }];

    if (useWebSearch) {
      messages.push({
        role: "user",
        content: `下面是刚刚联网搜索得到的资料。搜索策略：优先使用最近 7 天资料，同时补充最近一年资料。请优先依据最近 7 天资料生成页面；如果一周内资料不足，再参考最近一年资料。如果资料不足或搜索失败，请在页面里避免编造具体事实，并在页面中提示“资料可能不完整”。\n\n${searchContext}`
      });
    }

    messages.push({ role: "user", content: userPrompt });

    const completionPayload = {
      model: selectedModel,
      messages
    };

    if (MODEL_OPTIONS[selectedModel].temperature !== undefined) {
      completionPayload.temperature = MODEL_OPTIONS[selectedModel].temperature;
    }

    console.log(
      `Generating page with model=${selectedModel}, webSearch=${useWebSearch}, sources=${searchResults.length}`
    );

    const completion = await client.chat.completions.create(completionPayload);
    const html = cleanHtml(completion.choices[0].message.content);
    const filename = `page_${Date.now()}.html`;
    const filepath = path.join(OUTPUT_DIR, filename);

    await fs.promises.writeFile(filepath, html, "utf-8");

    res.json({
      success: true,
      filename,
      url: `/outputs/${filename}`,
      html,
      modelUsed: selectedModel,
      modelLabel: MODEL_OPTIONS[selectedModel].label,
      searchResults,
      searchError
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({
      error: error.message || "生成失败，请检查 API Key、余额、网络，或者模型名。"
    });
  }
});

app.post("/deploy-netlify", async (req, res) => {
  try {
    const { filename } = req.body;

    if (!filename) {
      return res.status(400).json({ error: "缺少 filename。" });
    }

    const safeName = path.basename(filename);
    const htmlPath = path.join(OUTPUT_DIR, safeName);

    if (!fs.existsSync(htmlPath)) {
      return res.status(404).json({ error: "找不到这个网页文件。" });
    }

    const token = process.env.NETLIFY_TOKEN;

    if (!token) {
      return res.status(500).json({ error: "缺少 NETLIFY_TOKEN，请检查 .env。" });
    }

    const zip = new AdmZip();
    zip.addLocalFile(htmlPath, "", "index.html");
    zip.addFile(
      "_headers",
      Buffer.from(
        `/*
   Content-Type: text/html; charset=utf-8
 `,
        "utf-8"
      )
    );

    const zipBuffer = zip.toBuffer();

    const createSiteResponse = await fetch("https://api.netlify.com/api/v1/sites", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        name: `ai-page-${Date.now()}`
      })
    });
    const siteData = await createSiteResponse.json();

    if (!createSiteResponse.ok) {
      console.log(siteData);
      return res.status(500).json({ error: "创建 Netlify 站点失败。" });
    }

    const deployResponse = await fetch(
      `https://api.netlify.com/api/v1/sites/${siteData.id}/deploys`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/zip"
        },
        body: zipBuffer
      }
    );
    const deployData = await deployResponse.json();

    if (!deployResponse.ok) {
      console.log(deployData);
      return res.status(500).json({ error: "部署到 Netlify 失败。" });
    }

    res.json({
      success: true,
      siteUrl: siteData.ssl_url || siteData.url,
      deployUrl: deployData.deploy_ssl_url || deployData.ssl_url || deployData.url
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({
      error: error.message || "Netlify 自动部署失败，请检查 Token、网络或 Netlify 账号权限。"
    });
  }
});

app.listen(PORT, () => {
  console.log(`AI 网页生成器已启动：http://localhost:${PORT}`);
});
