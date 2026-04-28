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

const STYLE_OPTIONS = {
  auto: {
    label: "自动风格",
    prompt: "根据用户主题自动选择最合适的视觉风格。必须先判断页面类型，再选择差异化版式：产品/品牌页用强首屏和功能分区，榜单/资讯页用编辑台式布局，工具页用操作区+结果区，报告页用摘要+图表+洞察结构。"
  },
  minimal: {
    label: "极简高级",
    prompt: "采用极简高级风格：使用大留白、非对称首屏、少量精致分割线、大字号标题和克制色彩。避免密集卡片；优先使用宽幅信息区、横向对比区、精选重点区和简洁时间线。"
  },
  tech: {
    label: "科技未来",
    prompt: "采用科技未来风格：使用数据面板、指标条、分层网格、发光边线、终端/控制台感模块和动态状态指示。不要只做普通卡片；至少包含一个可视化区域，如指标矩阵、流程图、雷达式亮点或交互筛选面板。"
  },
  business: {
    label: "商务专业",
    prompt: "采用商务专业风格：使用清晰导航、关键指标摘要、表格/对比矩阵、流程步骤、风险提示或行动区。版式要像成熟 SaaS/咨询报告，信息密度适中，避免营销海报式空泛大卡片。"
  },
  magazine: {
    label: "杂志叙事",
    prompt: "采用杂志叙事风格：使用强标题、导语、分栏、侧边摘要、章节编号、引用块、编辑精选和节奏化长短内容。不要使用等宽卡片墙；要像专题杂志页面，有故事线和阅读节奏。"
  },
  playful: {
    label: "活泼趣味",
    prompt: "采用活泼趣味风格：使用轻快配色、贴纸感标签、弧形/波浪分区、互动按钮、随机/抽取/切换等轻交互。避免单调方框堆叠；可以使用非规则布局、气泡信息、任务清单或游戏化进度。"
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
    const selectedStyle = req.body.style || "auto";
    const useWebSearch = req.body.webSearch === true;
    const today = new Date().toISOString().slice(0, 10);
    const allowedModels = Object.keys(MODEL_OPTIONS);

    if (!allowedModels.includes(selectedModel)) {
      return res.status(400).json({ error: "不支持这个模型。" });
    }

    if (!STYLE_OPTIONS[selectedStyle]) {
      return res.status(400).json({ error: "不支持这个页面风格。" });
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
3. 必须是单文件 HTML，CSS 和 JS 都写在 HTML 里。
4. 不要使用外部图片链接，不要生成危险代码。
5. 当前日期是 ${today}。任何“最新、今天、最近、当前”等表述都必须以这个日期和联网资料为准。

高级质量规则：
1. 页面必须有清晰的信息层级，不要只堆卡片；首屏、主体内容、辅助信息要有明确结构。
2. 必须做移动端适配，避免文字、按钮、卡片、导航、图表在小屏幕溢出或重叠。
3. 配色要根据用户主题选择，避免所有页面都使用同一种紫蓝渐变。
4. 字体层级、间距、对比度要专业，正文必须易读，按钮文案必须清楚。
5. 如果生成仪表盘、榜单、报告、产品页、活动页或工具页，要补齐用户自然期待的控件、状态和交互。
6. 交互必须真实可用，按钮、筛选、切换、随机、复制、计算等功能如果出现在页面中，就要能运行。
7. 动画要克制、顺滑，不要影响阅读和操作。
8. 不要编造具体事实。资料不足时，在页面中明确提示“资料可能不完整”。
9. 如果提供了联网资料，必须优先使用联网资料，不要用过时记忆替代。
10. 对新闻、榜单、价格、政策、人物、产品、赛事等时效性内容，在页面文案中体现资料来源或更新时间。
11. 最终 HTML 必须能直接打开使用，不能缺少闭合标签，不能包含代码块标记。

版式强制要求：
1. 禁止把主体内容做成连续的一排排相同方框。最多只能有一个重复卡片区域，其余区域必须使用不同版式。
2. 至少使用 4 种不同内容结构，例如：强首屏、指标摘要、左右分栏、时间线、对比表、流程步骤、侧边栏、图表区、交互工具区、引用/洞察区。
3. 首屏必须是定制化构图，不能只是居中标题加按钮；要根据主题包含背景层次、关键卖点、状态/数据/导航或行动入口。
4. 如果内容适合数据表达，必须使用 CSS/HTML 做轻量可视化，例如条形图、进度环、排名条、指标矩阵或趋势卡，不要只写文字。
5. 每个板块要有明确用途和不同视觉节奏，避免所有 section 都是同样的圆角矩形。
6. 页面必须有完成度：包括头部/首屏、核心内容、辅助信息、结尾行动区或总结区。

页面风格要求：
${STYLE_OPTIONS[selectedStyle].prompt}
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
      styleUsed: selectedStyle,
      styleLabel: STYLE_OPTIONS[selectedStyle].label,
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
