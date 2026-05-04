const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const OpenAI = require("openai");
const AdmZip = require("adm-zip");
require("dotenv").config({ path: path.join(__dirname, ".env") });

const app = express();
const PORT = process.env.PORT || 3000;
const OUTPUT_DIR = path.join(__dirname, "outputs");

const SEARCH_RESULT_LIMIT = Number(process.env.SEARCH_RESULT_LIMIT || 10);
const SEARCH_MERGED_LIMIT = Number(process.env.SEARCH_MERGED_LIMIT || 24);
const SEARCH_TIMEOUT_MS = Number(process.env.SEARCH_TIMEOUT_MS || 12000);
const SEARCH_CACHE_TTL_MS = 10 * 60 * 1000;
const JOB_TTL_MS = 30 * 60 * 1000;
const SEARCH_TIERS = ["week", "year", "fiveYears", "any"];
const SEARCH_QUERY_VARIANTS_LIMIT = Number(process.env.SEARCH_QUERY_VARIANTS_LIMIT || 3);
const MAX_OUTPUT_TOKENS = Number(process.env.MAX_OUTPUT_TOKENS || 16384);
const PATCH_OUTPUT_TOKENS = Number(process.env.PATCH_OUTPUT_TOKENS || 8192);
const RESEARCH_OUTPUT_TOKENS = Number(process.env.RESEARCH_OUTPUT_TOKENS || 20000);
const RESEARCH_PATCH_TOKENS = Number(process.env.RESEARCH_PATCH_TOKENS || 10000);
const CONTINUATION_ATTEMPTS = Number(process.env.CONTINUATION_ATTEMPTS || 2);
const SEARCH_SNIPPET_LIMIT = Number(process.env.SEARCH_SNIPPET_LIMIT || 320);

const CLAUDE_GUIDELINES = (() => {
  try {
    const raw = fs.readFileSync(path.join(__dirname, "CLAUDE.md"), "utf-8");
    return raw.replace(/^#.*$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
  } catch {
    return "";
  }
})();

const searchCache = new Map();
const inFlightSearches = new Map();
const generateJobs = new Map();
const HTML_FENCE_RE = /```html/gi;
const JSON_FENCE_RE = /```json/gi;
const CODE_FENCE_RE = /```/g;
const HTML_START_RE = /<!doctype html|<html[\s>]/i;
const HTML_END_RE = /<\/html>/gi;
const COMPLETE_HTML_RE = /<\/html>\s*$/i;
const SCRIPT_OPEN_RE = /<script\b[^>]*>/gi;
const SCRIPT_CLOSE_RE = /<\/script>/gi;
const SCRIPT_BODY_RE = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
const SCRIPT_TAG_RE = /<script[\s>]/i;
const COMPACT_SPACE_RE = /\s+/g;
const INTERACTIVE_HINTS = [
  /<button[\s>]/i,
  /<select[\s>]/i,
  /<input[\s>]/i,
  /data-action=/i,
  /class=["'][^"']*(tab|modal|dropdown|accordion|filter|copy|random|calculator|carousel|wheel)/i
];

const MODEL_OPTIONS = {
  "deepseek-chat": { label: "快速模式", temperature: 0.8 },
  "deepseek-reasoner": { label: "思考模式", temperature: 0.45, visualAssets: true, planning: true, review: true },
  "deepseek-v4-pro": { label: "研究模式", temperature: 0.35, research: true }
};

const FRESHNESS_OPTIONS = {
  week: { label: "最近 7 天", brave: "pw", serperTbs: "qdr:w", days: 7, queryHint: "最近7天" },
  year: { label: "最近一年", brave: "py", serperTbs: "qdr:y", days: 365, queryHint: "最近一年" },
  fiveYears: { label: "最近五年", braveDateRange: true, serperDateRange: true, days: 365 * 5, queryHint: "最近五年" },
  any: { label: "不限时间", brave: null, serperTbs: null, queryHint: "" }
};

const STYLE_OPTIONS = {
  auto: {
    label: "自动风格",
    prompt:
      "根据主题先判断页面类型，再选择一个鲜明的版式原型，而不是只换背景。必须明确改变页面骨架：例如报告型用结论/KPI/矩阵，故事型用章节/旁注/封面，工具型用控制台/结果区，活动型用任务路径/奖励反馈。组件、导航、信息密度和交互方式都要贴合主题。",
    visualStyle: {
      fontDirection: "根据页面类型自动选择：正式/报告类选 Georgia + Inter Display 组合；科技/工具类选 mono 气质无衬线 + 中文无衬线；叙事/杂志类选有衬线标题 + 精致正文",
      paletteDirection: "根据主题内容判断色温走向，不预设单一色板。避免紫蓝渐变。",
      textureDirection: "至少使用噪点叠加 + 径向光斑，营造纸张或屏幕微纹理"
    }
  },
  minimal: {
    label: "极简高级",
    prompt:
      "极简高级必须像高端品牌册/建筑作品集：大留白、非对称网格、细分割线、窄栏注释、少量超大数字、横向标题轴和克制微交互。内容区不要用常规卡片堆叠，优先使用两栏/三栏错位、编号索引、静态目录、大片空白中的重点信息。禁止做成仪表盘、贴纸风、花哨渐变或密集数据墙。",
    visualStyle: {
      fontDirection: "标题用 Georgia / EB Garamond / Cormorant 等衬线字体（字重 400-600，字间距 -0.02em），正文用 Inter Display / General Sans 等精致无衬线（字重 350-400），中文优先 Noto Serif SC + PingFang SC 组合。字号跨度要大：标题可以 4rem-6rem，正文 0.875rem-1rem",
      paletteDirection: "暖白/奶油底色（hsl(30,20%,96%)-hsl(35,15%,98%)），深炭色文字（hsl(30,8%,12%)-hsl(30,8%,25%)），琥珀/铜色作为唯一点缀色。整体配色像高端印刷品，不是屏幕界面",
      textureDirection: "必须叠加 SVG 噪点纹理（opacity 0.03-0.05），用 1px rgba(0,0,0,0.04-0.06) 细线做分隔，卡片用极淡阴影（spread 0，blur 大），背景用不对称径向光斑打破平面感"
    }
  },
  tech: {
    label: "科技未来",
    prompt:
      "科技未来必须像数据指挥舱/系统控制台：顶部状态栏、实时指标带、雷达/环形指标、命令台、HUD 浮层、模块化数据岛、扫描线、状态灯和可切换面板。布局应更密集、网格化、带监控感；交互优先筛选、tab、状态切换、复制/刷新反馈。禁止只换成蓝紫背景后仍然是普通营销卡片。",
    visualStyle: {
      fontDirection: "标题用 JetBrains Mono / Fira Code / Geist Mono 等等宽或半等宽字体，正文用 Inter Display / Satoshi，中文用 Noto Sans SC。字间距紧凑（-0.03em 标题，0 正文），营造系统终端感",
      paletteDirection: "深色底优先（hsl(220,12%,6%)-hsl(220,10%,10%)），青绿/琥珀作为数据高亮色，文字用 hsl(220,8%,70%)-hsl(220,8%,85%)。面板用半透明深色 + backdrop-filter 毛玻璃。发光色（neon accent）只用于数据和状态指示",
      textureDirection: "必须使用网格线底纹（CSS repeating-linear-gradient，opacity 0.04-0.08），可选扫描线动画（CSS 渐变 + animation），面板用 1px 亮边框（rgba(255,255,255,0.06-0.1)），关键数据区加微小的 box-shadow 发光"
    }
  },
  business: {
    label: "商务专业",
    prompt:
      "商务专业必须像咨询报告/管理驾驶舱：先给执行摘要和关键结论，再给 KPI 条、风险/机会双栏、决策矩阵、流程路线、成本收益或优先级表。视觉应克制、信息密度高、便于扫描和比较；交互优先排序、筛选、展开详情、方案对比。禁止杂志式大封面、游戏化贴纸或纯视觉展示。",
    visualStyle: {
      fontDirection: "标题用 Georgia / DM Serif Display（字重 600-700），正文用 Inter Display / Satoshi（字重 400-450），中文用 Noto Serif SC + PingFang SC。信息密度高但字间距不拥挤，行高 1.5-1.65",
      paletteDirection: "以海军蓝（hsl(215,20%,18%)）或深灰蓝为主色，白底为主，点缀用深金/铜色（hsl(35,50%,45%)-hsl(40,45%,55%)）。表格和图表区域用极淡的 hsl(215,15%,96%) 底色区分。整体配色像麦肯锡/贝恩报告",
      textureDirection: "轻噪点（opacity 0.02-0.04），表格/卡片用极细 1px 分隔线（rgba(0,0,0,0.05)），KPI 数字用粗体大号展示，重点数据可加微妙的 background-clip 文字渐变"
    }
  },
  magazine: {
    label: "杂志叙事",
    prompt:
      "杂志叙事必须像专题长文/编辑部页面：专题封面首屏、超大标题、导语、章节目录、跨栏正文、侧边批注、引用块、图注、错落封面图形和节奏化分段。交互优先目录跳转、展开注释、章节切换。不要做成仪表盘/KPI 报告或一组同质卡片；重点是阅读节奏和叙事层次。",
    visualStyle: {
      fontDirection: "标题必须用 Playfair Display / Cormorant Garamond / EB Garamond 等有强烈个性的衬线字体（字重 600-800，字间距 -0.03em），正文用 Georgia / Lora / Source Serif 4 等舒适衬线（字重 400，行高 1.7-1.9），中文优先 Noto Serif SC。首屏标题可达 5rem-7rem，引导文用 italic 斜体。营造 Vogue/New Yorker 级别的排版质感",
      paletteDirection: "暖白纸色底（hsl(35,20%,95%)-hsl(40,15%,98%)），深棕黑文字（hsl(30,10%,8%)-hsl(30,8%,15%)），点缀用复古红/深棕/暗金。整体配色像高端杂志印刷品",
      textureDirection: "噪点纹理必备（opacity 0.04-0.06），首屏用大幅 SVG 图形/插画作为视觉锚点，章节间用装饰性分隔线（2px 渐变线），侧边批注用细线框 + 小字号斜体。正文区 max-width 控制在 640-720px 保证可读性"
    }
  },
  playful: {
    label: "活泼趣味",
    prompt:
      "活泼趣味必须像互动玩具/任务板：贴纸、徽章、气泡、任务卡、抽取按钮、轮盘/翻牌/投票、弧形分区、游戏化进度和即时反馈。布局可以更非规则、更有层次和动势；交互至少有一个真实趣味玩法。禁止做成严肃报告、极简留白或只在背景上加波浪。",
    visualStyle: {
      fontDirection: "标题用 Fredoka / Nunito / Quicksand 等圆润无衬线（字重 600-800），正文用 Commissioner / DM Sans（字重 400-500），中文用 ZCOOL / 站酷系列或 PingFang SC 圆体。允许更活泼的字间距和行高",
      paletteDirection: "明亮但不刺眼的糖果色或马卡龙色系：柔粉（hsl(350,70%,80%)）、薄荷绿（hsl(160,60%,75%)）、奶油黄（hsl(45,80%,80%)）、天空蓝（hsl(200,60%,75%)）。底色保持暖白或浅奶油色，避免高饱和荧光色影响阅读",
      textureDirection: "允许装饰性 SVG 贴纸/徽章/气泡元素，背景可用圆点阵（radial-gradient dot pattern）或柔和波浪 SVG 分区，卡片用略大的 border-radius（16-24px）但必须配合阴影层次防止看起来扁平"
    }
  }
};

const DEFAULT_INTERACTION = {
  prompt:
    "加入适量实用交互：标签切换、展开折叠、筛选、排序、复制、简单表单反馈等。交互数量适中，优先保证稳定可用。"
};

const STAGE_LABELS = {
  queued: "正在创建生成任务...",
  validating: "正在检查需求和模型...",
  searching: "正在联网搜索最新资料...",
  preparing: "正在整理资料并注入生成规则...",
  generating: "正在等待 AI 生成完整网页...",
  saving: "正在保存预览结果...",
  completed: "生成完成，正在展示预览...",
  failed: "生成失败，请查看错误信息。"
};

const client = new OpenAI({
  apiKey: process.env.DEEPSEEK_API_KEY,
  baseURL: "https://api.deepseek.com"
});

app.use(express.json({ limit: "10mb" }));
app.use(express.static("public", { maxAge: process.env.NODE_ENV === "production" ? "1h" : 0 }));
app.use("/outputs", express.static("outputs", { maxAge: "10m" }));

if (!fs.existsSync(OUTPUT_DIR)) fs.mkdirSync(OUTPUT_DIR, { recursive: true });

app.get("/health", (req, res) => {
  res.json({ ok: true, app: "ai-web-maker", time: new Date().toISOString() });
});

function setStage(job, stage) {
  if (!job) return;
  job.stage = stage;
  job.stageLabel = STAGE_LABELS[stage] || stage;
  job.updatedAt = Date.now();
}

function cleanHtml(text = "") {
  const stripped = text.replace(HTML_FENCE_RE, "").replace(CODE_FENCE_RE, "").trim();
  const start = stripped.search(HTML_START_RE);
  const endMatch = stripped.match(HTML_END_RE);
  if (start !== -1 && endMatch && endMatch.length) {
    const lastEnd = stripped.toLowerCase().lastIndexOf("</html>") + "</html>".length;
    return stripped.slice(start, lastEnd).trim();
  }
  return stripped;
}

function cleanJson(text = "") {
  return text
    .replace(JSON_FENCE_RE, "")
    .replace(CODE_FENCE_RE, "")
    .trim();
}

function hasCompleteHtml(text = "") {
  return COMPLETE_HTML_RE.test(cleanHtml(text));
}

async function createCompletionWithContinuation(payload, options = {}) {
  const mode = options.mode || "text";
  const messages = payload.messages.slice();
  const onChunk = options.onChunk;
  const isStreaming = payload.stream === true;
  let content = "";
  let lastCompletion = null;

  for (let attempt = 0; attempt <= CONTINUATION_ATTEMPTS; attempt++) {
    if (isStreaming && attempt === 0) {
      const stream = await client.chat.completions.create({ ...payload, messages });
      for await (const chunk of stream) {
        const delta = chunk.choices?.[0]?.delta?.content || "";
        if (delta) {
          content += delta;
          if (onChunk) onChunk(delta, content);
        }
      }
      lastCompletion = stream;
    } else {
      const completion = await client.chat.completions.create({ ...payload, messages, stream: false });
      lastCompletion = completion;
      const choice = completion.choices[0] || {};
      const chunk = choice.message?.content || "";
      content += chunk;
      if (onChunk) onChunk(chunk, content);
    }

    if (mode !== "html" || hasCompleteHtml(content)) {
      return { content, completion: lastCompletion };
    }

    messages.length = 0;
    messages.push(
      ...payload.messages,
      { role: "assistant", content },
      {
        role: "user",
        content:
          "你的 HTML 输出被截断了。请从上一次停止的位置继续输出剩余内容，只输出续写内容，不要重复已经输出的内容，直到完整的 </html> 结束。"
      }
    );
  }

  return { content, completion: lastCompletion };
}

function parsePatchResponse(text) {
  const cleaned = cleanJson(text);
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    throw new Error("局部修改失败：AI 没有返回可用的 JSON 补丁。");
  }

  let data;
  try {
    data = JSON.parse(cleaned.slice(start, end + 1));
  } catch (error) {
    throw new Error(`局部修改失败：补丁 JSON 格式错误：${error.message}`);
  }

  if (!Array.isArray(data.patches) || !data.patches.length) {
    throw new Error("局部修改失败：AI 没有给出任何可应用的补丁。");
  }

  return data.patches;
}

function applyHtmlPatches(html, patches) {
  let updated = html;
  const limitedPatches = patches.slice(0, 12);

  for (const patch of limitedPatches) {
    const find = typeof patch.find === "string" ? patch.find : "";
    const replace = typeof patch.replace === "string" ? patch.replace : "";

    if (!find) throw new Error("局部修改失败：补丁缺少 find 字段。");
    if (!updated.includes(find)) {
      throw new Error("局部修改失败：补丁片段没有匹配到当前 HTML，请换一种更小的修改要求再试。");
    }

    updated = updated.replace(find, replace);
  }

  return updated;
}

function compactForComparison(value = "") {
  return String(value).replace(COMPACT_SPACE_RE, " ").trim();
}

function patchHasVisibleChange(patch) {
  return compactForComparison(patch.find) !== compactForComparison(patch.replace);
}

function getOuterTagName(html = "") {
  const match = String(html).trim().match(/^<([a-z][\w:-]*)\b/i);
  return match ? match[1].toLowerCase() : "";
}

function assertSelectedBlockBoundary(originalBlock, updatedBlock) {
  const originalTag = getOuterTagName(originalBlock);
  const updatedTag = getOuterTagName(updatedBlock);
  if (!originalTag || originalTag !== updatedTag) {
    throw new Error("局部修改失败：AI 改变了选中区块的外层结构，请重新描述更具体的局部修改。");
  }

  if (/<\/?(?:html|head|body|style|script|link|meta|title)\b/i.test(updatedBlock)) {
    throw new Error("局部修改失败：AI 试图写入会影响全局页面的标签。请把要求限制在这个区块内部的文字、布局或内联样式。");
  }
}

function composeSelectedBlockPatch(currentHtml, selectedHtml, patches) {
  if (!selectedHtml || !currentHtml.includes(selectedHtml)) {
    throw new Error("局部修改失败：选中区块和当前页面不一致，请重新点选这个区块后再试。");
  }

  let updatedBlock = selectedHtml;
  for (const patch of patches.slice(0, 12)) {
    const find = typeof patch.find === "string" ? patch.find : "";
    const replace = typeof patch.replace === "string" ? patch.replace : "";
    if (!find) throw new Error("局部修改失败：AI 返回的局部补丁缺少 find 字段。");
    if (find === selectedHtml) {
      updatedBlock = replace;
      continue;
    }
    if (!selectedHtml.includes(find) || !updatedBlock.includes(find)) {
      throw new Error("局部修改失败：AI 返回的补丁没有匹配到选中区块，请换一个更具体的修改要求再试。");
    }
    updatedBlock = updatedBlock.replace(find, replace);
    assertSelectedBlockBoundary(selectedHtml, updatedBlock);
  }

  assertSelectedBlockBoundary(selectedHtml, updatedBlock);
  const selectedPatch = { find: selectedHtml, replace: updatedBlock };
  if (!patchHasVisibleChange(selectedPatch)) {
    throw new Error("局部修改失败：AI 没有对选中区块做出有效变化，请把修改要求说得更具体一些。");
  }
  return [selectedPatch];
}

function assertInteractiveHtml(html) {
  if (!COMPLETE_HTML_RE.test(html)) {
    throw new Error("生成结果不完整，HTML 没有正常结束。请重试，或减少一次修改的内容。");
  }

  const scriptOpenCount = (html.match(SCRIPT_OPEN_RE) || []).length;
  const scriptCloseCount = (html.match(SCRIPT_CLOSE_RE) || []).length;
  if (scriptOpenCount !== scriptCloseCount) {
    throw new Error("生成结果不完整，脚本没有正常闭合。请重试，或减少一次修改的内容。");
  }

  const scripts = [...html.matchAll(SCRIPT_BODY_RE)].map((match) => match[1]);
  for (const script of scripts) {
    try {
      new Function(script);
    } catch (error) {
      throw new Error(`生成结果里的脚本语法不完整或有错误：${error.message}`);
    }
  }

  const hasScript = SCRIPT_TAG_RE.test(html);
  const hasInteractiveElement = INTERACTIVE_HINTS.some((pattern) => pattern.test(html));

  if (hasInteractiveElement && !hasScript) {
    throw new Error("生成结果包含交互控件，但缺少脚本逻辑。请重新生成或减少交互要求。");
  }
}

async function saveOutputHtml(html) {
  const cleaned = cleanHtml(html);
  assertInteractiveHtml(cleaned);
  const filename = `page_${Date.now()}.html`;
  const filepath = path.join(OUTPUT_DIR, filename);
  await fs.promises.writeFile(filepath, cleaned, "utf-8");
  return { filename, url: `/outputs/${filename}`, html: cleaned };
}

function getFreshnessOption(value) {
  return FRESHNESS_OPTIONS[value] || FRESHNESS_OPTIONS.week;
}

function formatDateForQuery(date) {
  return date.toISOString().slice(0, 10);
}

function formatDateForGoogleTbs(date) {
  return `${date.getMonth() + 1}/${date.getDate()}/${date.getFullYear()}`;
}

function getDateRange(days) {
  const end = new Date();
  const start = new Date(end);
  start.setDate(start.getDate() - days);
  return { start, end };
}

function buildFreshQuery(query, freshness) {
  const option = getFreshnessOption(freshness);
  if (freshness === "any") return query;
  return `${query} ${option.queryHint || "最新"} 最新 ${formatDateForQuery(new Date())}`;
}

function buildResearchQueries(query) {
  const compact = String(query || "").trim();
  if (!compact) return [];

  const lower = compact.toLowerCase();
  const queries = [compact];
  const isRanking = /榜单|排行|排名|top|best|rank|销量|推荐/.test(lower);
  const isGame = /游戏|手游|端游|steam|switch|ps5|xbox|game|games|rpg|moba|fps/.test(lower);

  if (isRanking) {
    queries.push(`${compact} list ranking comparison data`);
    queries.push(`${compact} top 20 entries details`);
  }
  if (isGame) {
    queries.push(`${compact} wiki characters items maps mechanics`);
    queries.push(`${compact} database guide roster weapons levels`);
  }
  if (!isRanking && !isGame) {
    queries.push(`${compact} latest data report`);
  }

  return [...new Set(queries)].slice(0, SEARCH_QUERY_VARIANTS_LIMIT);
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
  const freshnessLabel = getFreshnessOption(freshness).label;
  return results.map((item) => ({ ...item, freshness, freshnessLabel }));
}

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = SEARCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const text = await response.text();
    return { response, data: text ? JSON.parse(text) : {} };
  } finally {
    clearTimeout(timer);
  }
}

async function searchWithBrave(query, freshness) {
  if (!process.env.BRAVE_SEARCH_API_KEY) return null;

  const url = new URL("https://api.search.brave.com/res/v1/web/search");
  url.searchParams.set("q", query);
  url.searchParams.set("count", String(SEARCH_RESULT_LIMIT));
  url.searchParams.set("country", "CN");
  url.searchParams.set("search_lang", "zh-hans");
  url.searchParams.set("text_decorations", "false");
  url.searchParams.set("safesearch", "moderate");

  const freshnessOption = getFreshnessOption(freshness);
  if (freshnessOption.brave) url.searchParams.set("freshness", freshnessOption.brave);
  if (freshnessOption.braveDateRange && freshnessOption.days) {
    const range = getDateRange(freshnessOption.days);
    url.searchParams.set("freshness", `${formatDateForQuery(range.start)}to${formatDateForQuery(range.end)}`);
  }

  const { response, data } = await fetchJsonWithTimeout(url, {
    headers: {
      Accept: "application/json",
      "Accept-Encoding": "gzip",
      "X-Subscription-Token": process.env.BRAVE_SEARCH_API_KEY
    }
  });

  if (!response.ok) throw new Error(data?.error?.message || "Brave Search 搜索失败");
  return normalizeSearchResults(data.web?.results || []);
}

async function searchWithSerper(query, freshness) {
  if (!process.env.SERPER_API_KEY) return null;

  const body = { q: query, gl: "cn", hl: "zh-cn", num: SEARCH_RESULT_LIMIT };
  const freshnessOption = getFreshnessOption(freshness);
  if (freshnessOption.serperTbs) body.tbs = freshnessOption.serperTbs;
  if (freshnessOption.serperDateRange && freshnessOption.days) {
    const range = getDateRange(freshnessOption.days);
    body.tbs = `cdr:1,cd_min:${formatDateForGoogleTbs(range.start)},cd_max:${formatDateForGoogleTbs(range.end)}`;
  }

  const { response, data } = await fetchJsonWithTimeout("https://google.serper.dev/search", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-API-KEY": process.env.SERPER_API_KEY },
    body: JSON.stringify(body)
  });

  if (!response.ok) throw new Error(data?.message || "Serper 搜索失败");
  return normalizeSearchResults(
    (data.organic || []).map((item) => ({
      title: item.title,
      url: item.link,
      description: item.snippet,
      date: item.date
    }))
  );
}

async function searchWeb(query, freshness) {
  const finalQuery = buildFreshQuery(query.trim(), freshness);
  if (!finalQuery) return [];

  const cacheKey = `${freshness}:${finalQuery}`;
  const cached = searchCache.get(cacheKey);
  if (cached && Date.now() - cached.createdAt < SEARCH_CACHE_TTL_MS) return cached.results;
  if (inFlightSearches.has(cacheKey)) return inFlightSearches.get(cacheKey);

  const promise = (async () => {
    const providers = [
      process.env.BRAVE_SEARCH_API_KEY ? searchWithBrave(finalQuery, freshness) : null,
      process.env.SERPER_API_KEY ? searchWithSerper(finalQuery, freshness) : null
    ].filter(Boolean);

    if (!providers.length) {
      throw new Error("缺少搜索服务 Key。请在 .env 中配置 BRAVE_SEARCH_API_KEY 或 SERPER_API_KEY。");
    }

    const settled = await Promise.allSettled(providers);
    const successful = settled
      .filter((item) => item.status === "fulfilled" && Array.isArray(item.value))
      .map((item) => item.value);
    const results = mergeSearchResults(successful, SEARCH_RESULT_LIMIT);
    if (results.length) {
      searchCache.set(cacheKey, { createdAt: Date.now(), results });
      return results;
    }

    const errors = settled
      .filter((item) => item.status === "rejected")
      .map((item) => item.reason?.message)
      .filter(Boolean);
    throw new Error(errors.join("；") || "搜索服务未返回可用结果。");
  })().finally(() => inFlightSearches.delete(cacheKey));

  inFlightSearches.set(cacheKey, promise);
  return promise;
}

function mergeSearchResults(groups, limit = SEARCH_MERGED_LIMIT) {
  const seen = new Set();
  const merged = [];
  const addItem = (item) => {
    const normalizedTitle = (item.title || "").replace(/\s+/g, "").toLowerCase();
    const keys = [item.url, normalizedTitle].filter(Boolean);
    if (!keys.length || keys.some((key) => seen.has(key))) return false;

    keys.forEach((key) => seen.add(key));
    merged.push({ ...item, index: merged.length + 1 });
    return true;
  };

  for (const group of groups) {
    for (const item of group) {
      if (addItem(item)) break;
    }
  }

  for (const group of groups) {
    for (const item of group) {
      addItem(item);
      if (merged.length >= limit) return merged;
    }
  }

  return merged;
}

async function searchWebLayered(query) {
  const queries = buildResearchQueries(query);
  const settled = await Promise.all(
    SEARCH_TIERS.flatMap((freshness) => queries.map(async (searchQuery) => {
      try {
        const results = tagResults(await searchWeb(searchQuery, freshness), freshness);
        return {
          freshness,
          results,
          error: results.length ? "" : `${getFreshnessOption(freshness).label}：未返回搜索结果`
        };
      } catch (error) {
        return { freshness, results: [], error: `${getFreshnessOption(freshness).label}：${error.message}` };
      }
    }))
  );

  const results = mergeSearchResults(settled.map((item) => item.results));
  const errors = settled.map((item) => item.error).filter(Boolean);
  if (!results.length && errors.length) throw new Error(errors.join("；"));
  return { results, errors };
}

function truncateText(text = "", limit = SEARCH_SNIPPET_LIMIT) {
  const compact = String(text).replace(COMPACT_SPACE_RE, " ").trim();
  return compact.length > limit ? `${compact.slice(0, limit)}...` : compact;
}

function buildSearchContext(results) {
  if (!results.length) return "未搜索到可用资料。";
  return results
    .slice(0, SEARCH_MERGED_LIMIT)
    .map((item) =>
      [
        `资料 ${item.index}${item.freshnessLabel ? `（${item.freshnessLabel}）` : ""}`,
        `标题：${truncateText(item.title, 80)}`,
        item.url ? `链接：${item.url}` : "",
        item.publishedDate ? `日期：${item.publishedDate}` : "",
        item.description ? `摘要：${truncateText(item.description)}` : ""
      ]
        .filter(Boolean)
        .join("\n")
    )
    .join("\n\n");
}

function validateGenerateInput(body) {
  const userPrompt = body.prompt;
  const selectedModel = body.model || "deepseek-chat";
  const selectedStyle = body.style || "auto";
  const modelOption = MODEL_OPTIONS[selectedModel];

  if (!modelOption) throw new Error("不支持这个模型。");
  if (!STYLE_OPTIONS[selectedStyle]) throw new Error("不支持这个页面风格。");
  if (!userPrompt || !userPrompt.trim()) throw new Error("你还没输入需求。");

  return { userPrompt, selectedModel, selectedStyle, useWebSearch: modelOption.research || body.webSearch === true };
}

function validateRefineInput(body) {
  const instruction = body.instruction;
  const currentHtml = body.html;
  const selectedModel = body.model || "deepseek-chat";
  const selectedStyle = body.style || "auto";
  const selectedBlock = body.selectedBlock && typeof body.selectedBlock === "object"
    ? {
        path: typeof body.selectedBlock.path === "string" ? body.selectedBlock.path : "",
        label: typeof body.selectedBlock.label === "string" ? body.selectedBlock.label : "",
        html: typeof body.selectedBlock.html === "string" ? body.selectedBlock.html : ""
      }
    : null;

  if (!MODEL_OPTIONS[selectedModel]) throw new Error("不支持这个模型。");
  if (!STYLE_OPTIONS[selectedStyle]) throw new Error("不支持这个页面风格。");
  if (!currentHtml || !currentHtml.trim()) throw new Error("还没有可修改的网页。");
  if (!instruction || !instruction.trim()) throw new Error("先输入你想怎么修改当前网页。");
  if (currentHtml.length > 220000) throw new Error("当前网页太大，无法继续修改。");

  if (selectedBlock && (!selectedBlock.path || !selectedBlock.html)) {
    throw new Error("局部修改缺少选中区块信息，请重新点选区块后再试。");
  }

  return { instruction: instruction.trim(), currentHtml, selectedModel, selectedStyle, selectedBlock };
}

function buildSystemPrompt(today, selectedStyle) {
  return `
你是一个高级前端网页生成器。用户会描述想要的网站，你只输出完整 HTML 文件代码。

硬性要求：
1. 只输出 HTML 代码，不要解释。
2. 不要 Markdown，不要代码块符号。
3. 必须是单文件 HTML，CSS 和 JS 都写在 HTML 里。
4. 不要使用外部图片链接，不要生成危险代码；如需图片，只能使用内联 SVG、CSS 图形、渐变纹理、图标化插画或数据可视化生成。
5. 当前日期是 ${today}。任何"最新、今天、最近、当前"等表述都必须以这个日期和联网资料为准。

高级质量规则：
1. 页面必须有清晰的信息层级，不要只堆卡片；首屏、主体内容、辅助信息要有明确结构。
2. 必须做移动端适配，避免文字、按钮、卡片、导航、图表在小屏幕溢出或重叠。
3. 配色要根据用户主题选择，避免所有页面都使用同一种紫蓝渐变。
4. 字体层级、间距、对比度要专业，正文必须易读，按钮文案必须清楚。
5. 如果生成仪表盘、榜单、报告、产品页、活动页或工具页，要补齐用户自然期待的控件、状态和交互。
6. 交互必须真实可用，按钮、筛选、切换、弹窗、轮盘、标签页、折叠面板、随机、复制、计算等功能如果出现在页面中，就要能运行，不能只是视觉摆设。
7. 动画要克制、顺滑，不要影响阅读和操作。
8. 不要编造具体事实。资料不足时，不要在页面中说明资料不足，直接省略无依据的具体断言或改成泛化表达。
9. 如果提供了联网资料，必须优先使用联网资料，不要用过时记忆替代。
10. 对新闻、榜单、价格、政策、人物、产品、赛事等时效性内容，只写联网资料能支撑的信息；不要在页面文案中显示资料编号、来源列表或资料不足提示。
11. 最终 HTML 必须能直接打开使用，不能缺少闭合标签，不能包含代码块标记。
12. 页面应根据主题自动添加合适的相关视觉素材：例如内联 SVG 缩略图、主题插画、产品/人物/地点/行业的抽象封面、图标化图片卡、数据缩略图或视觉海报。缩略图必须与内容相关，不能使用无意义占位图。

交互可靠性规则：
1. 如果页面中出现 button、select、input、textarea、tab、modal、dropdown、accordion、carousel、filter、copy、random、calculator 等交互元素，必须在同一个 HTML 文件的 <script> 中提供对应事件监听。
2. 不要留下空的 onclick、href="#"、data-action 或只有 hover 效果的假交互；每个主要交互点击后都要有清晰的状态变化、内容变化、复制结果、筛选结果或提示反馈。
3. JS 必须使用原生浏览器 API，不要依赖外部库；推荐把绑定逻辑放在 DOMContentLoaded 或 script 末尾，确保元素存在后再绑定。
4. 修改 DOM 结构后，必须同步更新 JS 选择器，避免原本可用的交互因为 class/id 改名而失效。
5. 输出前自查：所有可点击控件都有事件绑定，所有筛选/切换控件能改变页面，所有弹窗/展开面板能打开和关闭。

版式强制要求：
1. 禁止把主体内容做成连续的一排排相同方框。最多只能有一个重复卡片区域，其余区域必须使用不同版式。
2. 至少使用 4 种不同内容结构，例如：强首屏、指标摘要、左右分栏、时间线、对比表、流程步骤、侧边栏、图表区、交互工具区、引用/洞察区。
3. 首屏必须是定制化构图，不能只是居中标题加按钮。
4. 如果内容适合数据表达，必须使用 CSS/HTML 做轻量可视化。
5. 至少在 2 个关键区域加入主题相关缩略图或插画元素，例如首屏封面视觉、榜单条目缩略图、新闻卡片缩略图、产品图形、地图/趋势/流程插画。必须用内联 SVG 或 CSS 实现，不能引用外部图片。
6. 每个板块要有明确用途和不同视觉节奏。
7. 页面必须有完成度：包括头部/首屏、核心内容、辅助信息。结尾自然收束即可，禁止添加"下一步""行动清单""行动建议""待办清单""任务清单"这类结尾模块。

页面风格要求：
${STYLE_OPTIONS[selectedStyle].prompt}

${buildVisualStyleGuide(selectedStyle)}

交互质量要求：
${DEFAULT_INTERACTION.prompt}

创意差异化强约束：
1. 背景禁止使用单一纯色或只有普通线性渐变；必须有主题化层次，例如柔和光斑、网格、纸张纹理、波浪分区、地图感底纹、装饰贴纸、数据扫描线或品牌色块。
2. 至少加入 2 个有记忆点的视觉组件，例如：互动轮盘、个性化贴纸、徽章云、浮动便签、雷达盘、趋势仪表、章节目录、时间轴、地图式信息块、对比滑块或抽取器。
3. 不同风格必须产生明显不同的版式和组件，不允许只是换颜色。
4. 当前选择的风格必须改变页面骨架、组件类型、信息密度和交互方式；禁止只改变背景、圆角、阴影、字体或配色。
5. 每个风格要采用对应的版式原型：极简像品牌册，科技像控制台，商务像咨询报告，杂志像专题编辑页，活泼像互动任务板。
6. 页面不能只是一列纵向 section。必须使用错落布局、分栏布局、浮层布局、横向滚动/标签切换、视觉锚点或非规则内容组。
`;
}

function buildVisualStyleGuide(selectedStyle) {
  const vs = STYLE_OPTIONS[selectedStyle]?.visualStyle;
  if (!vs) return "";
  return `
当前风格的视觉执行指南（必须遵守）：
- 字体方向：${vs.fontDirection}
- 色板方向：${vs.paletteDirection}
- 纹理方向：${vs.textureDirection}`;
}

function buildVisualAssetRequirement() {
  return `
思考模式深度输出要求：
1. 视觉系统必须更完整
- 不要只做彩色卡片。必须构建一套主题视觉系统：首屏主视觉、图标语言、纹理/图形母题、数据图形样式、区块缩略图风格要相互呼应。
- 至少包含 1 个显著的主题首屏视觉，以及至少 3 个内容相关且彼此不同的缩略图/插画/数据小图。
- 视觉素材必须用内联 SVG、CSS 插画、CSS 纹理、图标组合或轻量 HTML/CSS 数据图实现；不能使用外部图片或库。
- 每个视觉素材要绑定具体内容，例如产品、地点、人物、趋势、流程、榜单、风险或结论，不能是无意义占位图。

2. 交互必须更像完整工具
- 至少实现 1 个复合交互模块，而不是只有简单按钮：例如对比器、计算器、评分器、筛选排序面板、交互式时间线、方案切换器、路线图筛选、投票/抽取/翻牌工具。
- 复合交互必须有真实状态变化、结果区、空状态/反馈文案，并能连续使用。
- 其它交互可以克制，但所有控件都必须能改变页面内容或状态。

3. 信息密度必须更高
- 主动补齐专题/报告/工具页需要的信息结构：摘要、关键结论、核心数据/证据、对比、风险/限制；不要额外展示来源或更新时间说明，也不要在页面结尾加"下一步计划"或"行动建议"模块。
- 页面应像完整专题或实用工具，不像漂亮展示页。每个区块都要承担不同信息任务。
- 对时效性或事实类主题，只使用联网资料能支撑的具体信息；不要显示资料更新时间、来源提示或资料不足说明，证据不足的具体断言直接省略或泛化。

4. 代码仍要克制
- 保持 4-6 个高质量区块，复用 CSS/JS，避免为了显得复杂而堆无意义 DOM。
- 移动端必须可用，复合交互在小屏也不能溢出。`;
}

function buildComponentLibraryPrompt() {
  return `
可复用组件模板库（生成时优先选用并组合，不要每次从零发明同质卡片）：
- HeroCover：定制首屏，包含主题主视觉、核心结论、辅助说明和一个明确动作/状态。
- InsightStrip：横向关键指标条，适合 3-5 个数据点或结论摘要。
- DecisionMatrix：二维对比矩阵，适合方案、产品、风险、优先级比较。
- TimelineRail：时间线/路线图，适合事件、流程、计划、版本、发展脉络。
- FilterableList：带筛选/排序/搜索的列表，必须有真实 JS 更新结果。
- CompareWorkbench：交互式对比器，可切换对象、参数或场景，并更新结果区。
- ScoreCalculator：评分器/计算器，用户选择或输入后输出建议、分数或等级。
- EvidenceAwareSummary：内部依据联网资料筛选事实的摘要区；最终页面不显示资料编号、来源列表或资料不足提示。
- RiskOpportunity：风险与机会双栏，适合报告、商业、政策、产品决策页。
组件使用规则：
- 每页选择 4-6 个组件，形成完整信息链路；不要把所有组件都堆上去。
- 至少 2 个组件要根据当前风格改变外观和交互形态。
- 如果使用 FilterableList、CompareWorkbench、ScoreCalculator、TimelineRail，必须写可运行 JS。`;
}

function buildButtonMotionRequirement() {
  return `
Button motion requirement:
- Every generated page must include smooth iOS-like micro-interactions for all clickable controls: button, .btn, .button, [role="button"], input[type="button"], input[type="submit"], and CTA-style links.
- Define reusable CSS motion tokens such as --ease-ios: cubic-bezier(0.22, 1, 0.36, 1), --ease-ios-control: cubic-bezier(0.2, 0.8, 0.2, 1), --duration-fast: 140ms, --duration-base: 260ms.
- Buttons should transition transform, box-shadow, background-color, border-color, color, opacity, and filter. Keep the motion subtle and premium: hover translateY(-1px) to translateY(-2px), active scale(0.97-0.99), focus-visible ring/outline.
- Do not animate width, height, left, top, or layout-affecting properties for buttons. Avoid jitter, bounce, shake, infinite pulsing, or loud decorative animation.
- Disabled and loading states must not jump; use opacity/cursor and keep stable dimensions.
- Add @media (prefers-reduced-motion: reduce) to disable transitions/animations for accessibility.`;
}

function buildFactGroundingRequirement() {
  return `
Fact grounding requirement:
- Use the provided web search results internally as the only source of concrete facts for time-sensitive or factual topics. Do not use model memory to invent rankings, prices, release dates, policies, statistics, people, scores, product specs, or news details.
- The final webpage must not show source markers such as [资料 1], citation brackets, source IDs, "资料不足", "资料未证实", "公开资料暂未显示", or a dedicated source/disclaimer section unless the user explicitly asks for sources.
- If a concrete detail is not clearly supported by the supplied search snippets, titles, dates, or URLs, omit it or rewrite it as a general non-specific statement. Never fill the gap with a guessed number, date, rank, price, policy detail, score, or product spec.
- Do not turn search-result snippets into stronger claims than they support. If a snippet is vague, keep the page general and avoid exact claims.
- If web search failed or returned too little information, still produce a useful page, but avoid exact time-sensitive claims.`;
}

function buildContentDepthInstruction(userPrompt, sourceCount) {
  const prompt = String(userPrompt || "").toLowerCase();
  const isRanking = /榜单|排行|排名|top|best|rank|销量|推荐/.test(prompt);
  const isGame = /游戏|手游|端游|steam|switch|ps5|xbox|game|games|rpg|moba|fps/.test(prompt);
  const lines = [
    `Content depth requirement: ${sourceCount} web results are available. Use breadth from the supplied results before generalizing.`
  ];

  if (isRanking) {
    lines.push(
      "For ranking/list pages, build a substantial list by default: target 12-20 entries when the supplied results support that many; never stop at 5-8 entries unless the sources truly contain fewer usable items.",
      "Each entry should carry useful structured fields such as category, key reason, differentiator, status/metric if supported, and a short note. Add search/filter/sort controls for the list."
    );
  }

  if (isGame) {
    lines.push(
      "For game-related pages, include a richer in-page data set when sources support it: target 12-24 concrete entities across characters, factions/classes, items/weapons, maps/levels, modes, mechanics, bosses, quests, or tips depending on the game.",
      "Represent game data as structured arrays or tables inside the HTML/JS so filters, comparison, loadout builders, galleries, or selectors have enough real content to feel usable."
    );
  }

  if (!isRanking && !isGame) {
    lines.push("Prefer information-rich pages with enough examples, comparisons, and concrete details to feel complete, while staying grounded in the supplied sources.");
  }

  lines.push("Do not invent unsupported facts. If a detail is not in the supplied results, omit it or keep it generic.");
  return lines.join("\n");
}

function buildFastSystemPrompt(today, selectedStyle, visualAssetsRequired = false) {
  return `
你是高级前端网页生成器，只输出可直接打开的完整单文件 HTML，不要 Markdown、解释或代码块。

${CLAUDE_GUIDELINES ? `编码行为准则（必须遵守）：
${CLAUDE_GUIDELINES}
` : ""}
硬性要求：
- 当前日期：${today}；最新/今日/当前类内容必须以用户资料和联网资料为准，资料不足时不要在页面中说明，直接省略无依据的具体断言或改成泛化表达。
- HTML/CSS/JS 都写在一个文件里；不要外链图片或外部库；需要视觉素材时用内联 SVG、CSS 图形、图标化插画或轻量数据图。
- 页面必须完整结束到 </html>，脚本标签闭合，所有按钮、筛选、tab、弹窗、复制、计算等交互都要真实可用。
- 输出紧凑代码：少注释、少重复 class，CSS/JS 合并复用，避免生成臃肿长页面；优先 4-6 个高质量区块，不要堆 8 个以上大 section。

质量标准：
- 首屏要有定制构图，不要只有居中标题；主体要有清晰信息层级、移动端适配、可读字号和专业间距。
- 至少使用 4 种内容结构，例如首屏、指标摘要、分栏洞察、对比/时间线、数据可视化。
- 避免整页同质卡片；最多一个重复卡片区，其余区块用不同布局节奏。
- 配色跟主题走，避免默认紫蓝渐变；背景要有主题化层次但保持轻量。
- 风格不能只体现在背景或颜色上；必须改变页面骨架、组件语言、信息密度和交互形式。
- 按风格选择版式原型：极简=品牌册/作品集，科技=控制台/监控台，商务=咨询报告/决策矩阵，杂志=专题编辑页，活泼=互动任务板/玩具界面。
- 交互适量实用：${DEFAULT_INTERACTION.prompt}

视觉精致度规则：
- 字体体系：标题和正文要有明显字体层级对比（标题更粗字重+更紧字间距，正文常规字重+舒适行高1.6-1.8）。必须选择有性格的字体组合，禁止使用 system-ui、Inter、Roboto、Arial、Space Grotesk 等已被过度使用的默认字体。西文标题优先选择 Georgia / EB Garamond / Playfair Display / DM Serif Display / Cormorant / Syne / Instrument Serif / Bebas Neue 等有辨识度的字体；中文优先 PingFang SC / Noto Serif SC / Source Han Serif；正文用精致的无衬线如 Inter Display / General Sans / Satoshi / Cabinet Grotesk 或中文 PingFang SC / Noto Sans SC。标题字间距 -0.02em 到 -0.04em，正文字间距 0 到 0.005em。禁止全页单一字号、单一字重。
- 间距节奏：所有 padding、margin、gap 必须使用 4px 或 8px 的倍数（4,8,12,16,20,24,32,40,48...），保持垂直节奏一致。区块间距必须明显大于元素内间距，形成清晰的呼吸层次。
- 色彩控制：根据主题内容确定一个明确的色温方向（暖/冷/中性），所有颜色围绕该方向展开，保持饱和度一致。主色不超过 3 个（1 个主导色 + 1 个辅助色 + 1 个点缀色）。中性文字色必须有温度感而非机械灰（暖色调用 hsl(30,8%,18%)-hsl(30,8%,55%)，冷色调用 hsl(220,8%,18%)-hsl(220,8%,55%)）。禁止 #000、#fff、#333、#666、#999 等无温度色值。禁止所有页面默认使用紫蓝渐变配色。
- 纹理层次：背景禁止大面积扁平纯色。必须叠加至少 2 层视觉深度：CSS radial-gradient 光斑、SVG feTurbulence 噪点滤镜（opacity 0.02-0.06）、CSS repeating-linear-gradient 点阵/网格线、conic-gradient 微光、或半透明渐变遮罩。噪点纹理是实现"高级纸质感"的关键技术，优先使用。
- 边框克制：分隔线和边框统一用 1px solid rgba(0,0,0,0.06) 到 rgba(0,0,0,0.12) 的 alpha 表达，禁止使用 #ccc/#ddd 等死灰色硬边框。优先用间距留白代替物理分隔线。

AI 审美规避清单（严禁出现以下模式）：
- 禁止使用 Inter、Roboto、Arial、Space Grotesk、system-ui 作为主要字体
- 禁止紫色渐变（#7c3aed→#06b6d4 或类似）配白色背景的默认配色方案
- 禁止整页全是相同圆角、相同间距的等大卡片矩阵
- 禁止扁平纯色背景（包括单一线性渐变），必须有纹理/光斑/噪点层次
- 禁止 button 和卡片只有简单的 :hover 变色，必须有平滑过渡和微动效
- 禁止全页无重点、无节奏变化的等宽纵向堆叠
- 禁止使用 emoji 作为图标替代，要么用 SVG 图标，要么用 CSS 图形

高级 CSS 质感技巧（必须应用至少 3 项）：
- Glassmorphism：使用 backdrop-filter: blur() saturate() 配合半透明背景营造毛玻璃质感
- 噪点纹理：SVG feTurbulence 滤镜 + opacity 0.02-0.06 叠加在页面顶层，制造纸张/胶片肌理
- 光影深度：使用径向渐变模拟非对称光源，卡片和面板用 box-shadow 层次区分海拔
- 错峰入场：关键元素使用 animation-delay 错开入场时间（50ms-100ms 阶梯），配合 animation-fill-mode: both
- 网格线底纹：CSS repeating-linear-gradient 生成 1px 格子底纹，透明度 0.03-0.06
- 微交互动效：所有可点击元素 hover 时 translateY(-1px) 到 (-2px) + box-shadow 加深，active 时 scale(0.97-0.99)，过渡使用 cubic-bezier(0.22,1,0.36,1)；禁止无过渡的突变 hover
- 文字渐变：标题可用 background-clip: text + linear-gradient 做金属感/色温感渐变文字

风格偏好：
${STYLE_OPTIONS[selectedStyle].prompt}

${buildVisualStyleGuide(selectedStyle)}

${buildComponentLibraryPrompt()}

${buildButtonMotionRequirement()}

${buildFactGroundingRequirement()}

${visualAssetsRequired ? buildVisualAssetRequirement() : ""}

输出策略：
- 先在内部规划，再直接输出 HTML。
- 内容、视觉和交互都要完成，但代码保持克制；不要为了装饰生成大量无意义 DOM。
`;
}

function buildResearchSystemPrompt(today, selectedStyle) {
  return `${buildFastSystemPrompt(today, selectedStyle)}

研究模式额外要求：
- 先在内部快速规划页面结构（页面类型、定位、4-6 个区块及其信息任务、视觉方向和核心交互），再直接输出 HTML。不要输出规划 JSON——规划只是你内部思考，最终只输出 HTML。
- 严格依据联网资料组织内容，避免泛泛文案。
- 页面要像完整专题/报告/工具，不像模板；关键结论要清晰，但不要显示资料编号、来源列表、更新时间说明或资料不足提示。
- 优先事实准确、结构清楚、视觉克制高级；不要为了显得丰富而增加无意义区块。
- 仍保持紧凑代码，推荐 4-6 个高质量区块。`;
}

function buildCompactResearchSystemPrompt(today, selectedStyle) {
  return `${buildFastSystemPrompt(today, selectedStyle)}

Research fallback:
- Generate a complete but compact page with exactly 4 substantial sections.
- Keep CSS and JS short and reusable.
- Prefer concise inline SVG/CSS visuals over large decorative DOM.
- Keep one meaningful compound interaction and a clear information structure: summary, key evidence/data, comparison or risk. Do not add source lists, insufficient-data disclaimers, or "next steps/action" panels.
- Finish the file completely through </html>.`;
}

function buildQualityReviewPrompt() {
  return `你是 HTML 质量审查器。只返回严格 JSON，不要 Markdown。
检查维度：完整 HTML、移动端适配、真实交互、结构是否单调、是否有假按钮/假筛选、脚本语法风险、所有按钮/CTA 是否有稳定顺滑的类 iOS 微交互过渡、是否存在联网资料没有支撑的具体事实/数字/排名/价格/日期/政策/赛事/产品参数、是否泄露 [资料 N] 标记或"资料不足/资料未证实"等提示。
事实审查规则：如果 HTML 中有"最新、当前、今日、最近、排名、价格、销量、政策、发布、CEO、得分、参数"等具体事实断言，但联网资料摘要无法支撑，则 ok=false，并在 fixInstruction 要求删除该断言或改写成不含具体数字/日期/排名的泛化表达。最终页面不要显示资料编号、来源列表或资料不足提示。
思考模式额外检查：是否有完整主题视觉系统（首屏主视觉、图标/纹理/缩略图风格一致）、至少 3 个内容相关缩略图/插画、至少 1 个真实复合交互模块（对比器/计算器/筛选排序/时间线/评分器等）、是否包含摘要/关键结论/证据或数据/风险限制等高信息密度结构，并且不泄露来源编号、资料不足提示，也不要在结尾加"下一步计划/行动建议"面板。
格式：{"ok":true,"issues":[],"fixInstruction":""}
如果有明显问题，ok=false，issues 写短句，fixInstruction 写给局部补丁编辑器的一句话修复要求。只报告真正影响质量或可用性的问题。`;
}

function parseLooseJson(text = "") {
  const cleaned = cleanJson(text);
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
}

function buildCompletionPayload(model, messages, maxTokens, opts = {}) {
  const modelOption = MODEL_OPTIONS[model] || {};
  const payload = { model, messages, max_tokens: maxTokens };
  if (modelOption.temperature !== undefined) payload.temperature = modelOption.temperature;
  if (opts.stream) payload.stream = true;
  if (opts.response_format) payload.response_format = opts.response_format;
  return payload;
}

async function reviewGeneratedHtml({ html, selectedModel, userPrompt, searchContext }) {
  const messages = [
    { role: "system", content: buildQualityReviewPrompt() },
    {
      role: "user",
      content: `用户需求：${userPrompt}\n\n联网资料摘要：\n${searchContext || "无"}\n\nHTML：\n${html.slice(0, 120000)}`
    }
  ];
  const completion = await createCompletionWithContinuation(
    buildCompletionPayload("deepseek-chat", messages, Math.min(PATCH_OUTPUT_TOKENS, 8192), { response_format: { type: "json_object" } })
  );
  return parseLooseJson(completion.content) || { ok: true, issues: [] };
}

async function autoRepairHtml({ html, instruction, selectedModel, selectedStyle }) {
  if (!instruction) return html;
  try {
    const patches = await createPatchForHtml({
      instruction,
      currentHtml: html,
      selectedModel,
      selectedStyle,
      maxTokens: Math.min(PATCH_OUTPUT_TOKENS, 8192)
    });
    return applyHtmlPatches(html, patches);
  } catch (error) {
    console.warn(`Auto repair patch failed, falling back to full HTML repair: ${error.message}`);
    return createRefinedHtmlFallback({
      instruction,
      currentHtml: html,
      selectedModel,
      selectedStyle
    });
  }
}

function getHtmlOutputTokenBudget(selectedModel) {
  const modelOption = MODEL_OPTIONS[selectedModel] || {};
  return modelOption.research || modelOption.planning || modelOption.review ? RESEARCH_OUTPUT_TOKENS : MAX_OUTPUT_TOKENS;
}

async function repairHtmlForSave({ html, validationError, instruction, selectedModel, selectedStyle }) {
  const repairInstruction = [
    "Fix the generated single-file HTML so it passes browser JavaScript syntax validation.",
    `Validation error: ${validationError.message}`,
    "The most common cause is unescaped CSS text, rgba(...) values, template strings, or quotes accidentally inserted into JavaScript.",
    "Preserve the page content, visual design, and interactions. Only change what is needed to make the HTML complete and the scripts valid.",
    instruction ? `Original user request: ${instruction}` : ""
  ].filter(Boolean).join("\n");

  try {
    const patched = cleanHtml(await autoRepairHtml({
      html,
      instruction: repairInstruction,
      selectedModel,
      selectedStyle
    }));
    assertInteractiveHtml(patched);
    return patched;
  } catch (patchError) {
    console.warn(`Patch repair failed, falling back to full HTML repair: ${patchError.message}`);
  }

  const repaired = cleanHtml(await createRefinedHtmlFallback({
    instruction: repairInstruction,
    currentHtml: html,
    selectedModel,
    selectedStyle
  }));
  assertInteractiveHtml(repaired);
  return repaired;
}

async function saveOutputHtmlWithRepair({ html, instruction, selectedModel, selectedStyle }) {
  try {
    return await saveOutputHtml(html);
  } catch (error) {
    console.warn(`Generated HTML failed validation, trying auto repair: ${error.message}`);
    const repaired = await repairHtmlForSave({
      html,
      validationError: error,
      instruction,
      selectedModel,
      selectedStyle
    });
    return saveOutputHtml(repaired);
  }
}

async function generatePage(body, job = null, callbacks = {}) {
  const emitStage = (stage) => {
    setStage(job, stage);
    if (callbacks.onStage) callbacks.onStage(stage, STAGE_LABELS[stage] || stage);
  };
  emitStage("validating");
  const { userPrompt, selectedModel, selectedStyle, useWebSearch } = validateGenerateInput(body);
  const modelOption = MODEL_OPTIONS[selectedModel] || {};
  const today = new Date().toISOString().slice(0, 10);
  let searchResults = [];
  let searchContext = "";
  let searchError = "";

  if (useWebSearch) {
    emitStage("searching");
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

  emitStage("preparing");
  const shouldReviewAfterGenerate = modelOption.research || modelOption.review;

  const messages = [{ role: "system", content: modelOption.research ? buildResearchSystemPrompt(today, selectedStyle) : buildFastSystemPrompt(today, selectedStyle, modelOption.visualAssets === true) }];

  if (useWebSearch) {
    messages.push({
      role: "user",
      content: `联网资料如下。事实接地硬规则：只能把下列资料标题、摘要、日期、链接中明确出现的信息写成具体事实；资料里没有的具体事实、数字、排名、价格、日期、政策、赛事结果、产品参数、人物/机构断言不要写，不能用常识或记忆补全。最终页面不要出现 [资料 N]、资料编号、来源列表、"资料不足"、"资料未证实"或类似免责声明；缺少证据时直接省略该具体信息，或改成不含具体数字/日期/排名的泛化表达。\n\n${searchContext}`
    });
  }
  messages.push({ role: "user", content: userPrompt });

  const useStreaming = !!callbacks.onChunk;
  const completionPayload = buildCompletionPayload(selectedModel, messages, getHtmlOutputTokenBudget(selectedModel), useStreaming ? { stream: true } : {});
  if (useWebSearch && completionPayload.temperature !== undefined) {
    completionPayload.temperature = Math.min(completionPayload.temperature, 0.35);
  }

  emitStage("generating");
  console.log(`Generating page with model=${selectedModel}, style=${selectedStyle}, webSearch=${useWebSearch}, sources=${searchResults.length}`);
  let completion = await createCompletionWithContinuation(completionPayload, { mode: "html", onChunk: callbacks.onChunk });
  if ((modelOption.research || modelOption.planning) && !hasCompleteHtml(completion.content)) {
    const compactMessages = messages.map((message, index) =>
      index === 0 ? { role: "system", content: buildCompactResearchSystemPrompt(today, selectedStyle) } : message
    );
    compactMessages.push({
      role: "user",
      content: "上一版输出仍然过长。请重做一个更紧凑但质量完整的版本：正好 4 个主要区块，代码更短，必须完整输出到 </html>。"
    });
    completion = await createCompletionWithContinuation(
      buildCompletionPayload(selectedModel, compactMessages, getHtmlOutputTokenBudget(selectedModel)),
      { mode: "html" }
    );
  }

  emitStage("saving");
  let html = cleanHtml(completion.content);
  if (shouldReviewAfterGenerate && hasCompleteHtml(html)) {
    const review = await reviewGeneratedHtml({ html, selectedModel, userPrompt, searchContext });
    if (review && review.ok === false && review.fixInstruction) {
      html = await autoRepairHtml({
        html,
        instruction: `根据质量审查修复页面：${review.fixInstruction}`,
        selectedModel,
        selectedStyle
      });
    }
  }
  const saved = await saveOutputHtmlWithRepair({
    html,
    instruction: userPrompt,
    selectedModel,
    selectedStyle
  });

  return {
    success: true,
    filename: saved.filename,
    url: saved.url,
    html: saved.html,
    modelUsed: selectedModel,
    modelLabel: MODEL_OPTIONS[selectedModel].label,
    styleUsed: selectedStyle,
    styleLabel: STYLE_OPTIONS[selectedStyle].label,
    searchResults,
    searchError
  };
}

async function createPatchForHtml({ instruction, currentHtml, selectedModel, selectedStyle, maxTokens = PATCH_OUTPUT_TOKENS }) {
  const messages = [
    {
      role: "system",
      content: `You are an HTML patch editor. Return strict JSON only, no Markdown or explanation.
Format: {"patches":[{"find":"an exact continuous string from the current HTML","replace":"replacement string"}]}
Rules: find must exist exactly and be long enough; change only relevant local parts; do not replace the whole body/style/script/html unless explicitly asked; preserve working JS; if DOM ids/classes change, include the matching JS selector patch; keep or add smooth iOS-like button transitions when editing controls; max 12 patches.`
    },
    {
      role: "user",
      content: `修改要求：${instruction}
页面风格偏好：${STYLE_OPTIONS[selectedStyle].label}
交互要求：${DEFAULT_INTERACTION.prompt}

当前完整 HTML：
${currentHtml}`
    }
  ];
  const completionPayload = buildCompletionPayload(selectedModel, messages, maxTokens, { response_format: { type: "json_object" } });
  if (MODEL_OPTIONS[selectedModel]?.temperature !== undefined) {
    completionPayload.temperature = Math.min(MODEL_OPTIONS[selectedModel].temperature, 0.2);
  }
  const completion = await createCompletionWithContinuation(completionPayload);
  return parsePatchResponse(completion.content);
}

async function createPatchForSelectedBlock({ instruction, currentHtml, selectedBlock, selectedModel, selectedStyle, maxTokens = PATCH_OUTPUT_TOKENS }) {
  if (!currentHtml.includes(selectedBlock.html)) {
    throw new Error("局部修改失败：选中区块和当前页面不一致，请重新点选这个区块后再试。");
  }

  const messages = [
    {
      role: "system",
      content: `You are a focused HTML block editor. Return strict JSON only, no Markdown.
Format: {"patches":[{"find":"an exact string from the selected block","replace":"replacement string"}]}
Rules:
- Edit only the selected block HTML provided by the user.
- Return replacements that stay inside the selected block; never output html/head/body/style/script/link/meta/title tags.
- Keep the same outer wrapper tag as the selected block. Change its attributes/classes/inline style if needed, but do not replace it with a full page, head/body, style block, or script block.
- Use inline styles or existing classes for visual changes. Do not rely on adding global CSS.
- Make the requested change clearly visible; do not return a no-op or tiny cosmetic change unless asked.
- Prefer replacing the entire selected block when the request affects layout, style, visual hierarchy, or multiple child elements.
- If the selected block contains buttons, links styled as buttons, tabs, filters, or CTA controls, keep or add smooth iOS-like transitions for hover, active, focus-visible, disabled, and loading states without animating layout size.
- Preserve valid HTML and existing working interactions unless the user asks to change them.
- Do not reference content outside the selected block.`
    },
    {
      role: "user",
      content: `User request: ${instruction}
Page style preference: ${STYLE_OPTIONS[selectedStyle].label}
Selected block label: ${selectedBlock.label || selectedBlock.path}
Selected block CSS path: ${selectedBlock.path}

Selected block HTML:
${selectedBlock.html}`
    }
  ];

  const completionPayload = buildCompletionPayload(selectedModel, messages, maxTokens, { response_format: { type: "json_object" } });
  if (MODEL_OPTIONS[selectedModel]?.temperature !== undefined) {
    completionPayload.temperature = Math.min(MODEL_OPTIONS[selectedModel].temperature, 0.25);
  }

  const completion = await createCompletionWithContinuation(completionPayload);
  return composeSelectedBlockPatch(currentHtml, selectedBlock.html, parsePatchResponse(completion.content));
}

async function createRefinedHtmlFallback({ instruction, currentHtml, selectedModel, selectedStyle }) {
  const messages = [
    {
      role: "system",
      content: `${buildFastSystemPrompt(new Date().toISOString().slice(0, 10), selectedStyle)}

You are now refining an existing single-file HTML page. Output the complete updated HTML document only.
Rules:
- Apply the user's requested global change to the current page.
- Preserve existing useful content, layout intent, interactions, and working JavaScript unless the user asks to change them.
- Keep it as one complete HTML file ending with </html>.
- Do not return JSON, Markdown, explanations, or code fences.`
    },
    {
      role: "user",
      content: `修改要求：${instruction}

当前完整 HTML：
${currentHtml}`
    }
  ];

  const completion = await createCompletionWithContinuation(
    buildCompletionPayload(
      selectedModel,
      messages,
      getHtmlOutputTokenBudget(selectedModel)
    ),
    { mode: "html" }
  );
  return cleanHtml(completion.content);
}

async function refinePage(body, job = null) {
  setStage(job, "validating");
  const { instruction, currentHtml, selectedModel, selectedStyle, selectedBlock } = validateRefineInput(body);

  setStage(job, "preparing");
  const messages = [
    {
      role: "system",
      content: `你是一个 HTML 局部补丁编辑器。你不能重写整页，只能返回 JSON 补丁。
输出必须是严格 JSON，不能 Markdown，不能解释。
JSON 格式：
{
  "patches": [
    { "find": "当前 HTML 中一段必须完全匹配的原文", "replace": "替换后的新内容" }
  ]
}
规则：
1. find 必须是当前 HTML 中真实存在的连续原文，必须足够长，避免误替换。
2. replace 只改用户要求相关的局部内容。
3. 除非用户明确要求，不要替换整个 <body>、整个 <style>、整个 <script> 或整个 HTML。
4. 如果需要新增交互，只替换相关 HTML 小片段和相关 JS 小片段；必须保留原有 JS 逻辑。
5. 不要删除原本可用的事件监听、函数、按钮、筛选、弹窗、标签页、轮盘、复制、计算等交互。
6. 如果改了 id/class/DOM，必须同时给出对应 JS 选择器补丁。
7. 最多返回 12 个 patches。`
    },
    {
      role: "user",
      content: `修改要求：${instruction}
页面风格偏好：${STYLE_OPTIONS[selectedStyle].label}
交互要求：${DEFAULT_INTERACTION.prompt}

当前完整 HTML：
${currentHtml}`
    }
  ];

  const completionPayload = buildCompletionPayload(selectedModel, messages, MODEL_OPTIONS[selectedModel]?.research ? RESEARCH_PATCH_TOKENS : PATCH_OUTPUT_TOKENS, { response_format: { type: "json_object" } });
  if (MODEL_OPTIONS[selectedModel].temperature !== undefined) {
    completionPayload.temperature = Math.min(MODEL_OPTIONS[selectedModel].temperature, 0.2);
  }

  setStage(job, "generating");
  console.log(`Patching page with model=${selectedModel}, style=${selectedStyle}, selectedBlock=${Boolean(selectedBlock)}`);
  let updatedHtml = currentHtml;
  if (selectedBlock) {
    const patches = await createPatchForSelectedBlock({
      instruction,
      currentHtml,
      selectedBlock,
      selectedModel,
      selectedStyle,
      maxTokens: MODEL_OPTIONS[selectedModel]?.research ? RESEARCH_PATCH_TOKENS : PATCH_OUTPUT_TOKENS
    });
    updatedHtml = applyHtmlPatches(currentHtml, patches);
  } else {
    try {
      const completion = await createCompletionWithContinuation(completionPayload);
      updatedHtml = applyHtmlPatches(currentHtml, parsePatchResponse(completion.content));
    } catch (error) {
      console.warn(`Patch refine failed, falling back to full HTML refine: ${error.message}`);
      updatedHtml = await createRefinedHtmlFallback({ instruction, currentHtml, selectedModel, selectedStyle });
    }
  }
  setStage(job, "saving");
  const saved = selectedBlock
    ? await saveOutputHtml(updatedHtml)
    : await saveOutputHtmlWithRepair({
      html: updatedHtml,
      instruction,
      selectedModel,
      selectedStyle
    });

  return {
    success: true,
    filename: saved.filename,
    url: saved.url,
    html: saved.html,
    modelUsed: selectedModel,
    modelLabel: MODEL_OPTIONS[selectedModel].label,
    styleUsed: selectedStyle,
    styleLabel: STYLE_OPTIONS[selectedStyle].label,
    searchResults: Array.isArray(body.searchResults) ? body.searchResults : [],
    searchError: ""
  };
}

function createGenerateJob() {
  const now = Date.now();
  const job = {
    id: crypto.randomUUID(),
    status: "running",
    stage: "queued",
    stageLabel: STAGE_LABELS.queued,
    result: null,
    error: "",
    createdAt: now,
    updatedAt: now
  };
  generateJobs.set(job.id, job);
  return job;
}

app.post("/generate", async (req, res) => {
  try {
    res.json(await generatePage(req.body));
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error.message || "生成失败，请检查 API Key、余额、网络，或者模型名。" });
  }
});

app.post("/save-html", async (req, res) => {
  try {
    const html = req.body.html;
    if (!html || !html.trim()) return res.status(400).json({ error: "缺少 HTML 内容。" });
    res.json({ success: true, ...(await saveOutputHtml(html)) });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error.message || "保存 HTML 失败。" });
  }
});

app.post("/generate-job", (req, res) => {
  try {
    validateGenerateInput(req.body);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }

  const job = createGenerateJob();

  generatePage(req.body, job)
    .then((result) => {
      job.status = "completed";
      job.result = result;
      setStage(job, "completed");
    })
    .catch((error) => {
      console.error(error);
      job.status = "failed";
      job.error = error.message || "生成失败，请检查 API Key、余额、网络，或者模型名。";
      setStage(job, "failed");
    });

  res.json({ jobId: job.id, stage: job.stage, stageLabel: job.stageLabel });
});

app.post("/generate-stream", async (req, res) => {
  try {
    validateGenerateInput(req.body);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no"
  });

  const sendSSE = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  try {
    const result = await generatePage(req.body, null, {
      onStage(stage, label) {
        sendSSE("stage", { stage, label });
      },
      onChunk(delta, fullContent) {
        sendSSE("chunk", { delta, fullContent });
      }
    });
    sendSSE("result", { success: true, ...result });
  } catch (error) {
    console.error(error);
    sendSSE("error", { error: error.message || "生成失败" });
  } finally {
    res.end();
  }
});

app.post("/refine-job", (req, res) => {
  try {
    validateRefineInput(req.body);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }

  const job = createGenerateJob();

  refinePage(req.body, job)
    .then((result) => {
      job.status = "completed";
      job.result = result;
      setStage(job, "completed");
    })
    .catch((error) => {
      console.error(error);
      job.status = "failed";
      job.error = error.message || "修改失败，请检查 API Key、余额、网络，或者模型名。";
      setStage(job, "failed");
    });

  res.json({ jobId: job.id, stage: job.stage, stageLabel: job.stageLabel });
});

app.get("/generate-status/:jobId", (req, res) => {
  const job = generateJobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: "找不到生成任务。" });

  res.json({
    jobId: job.id,
    status: job.status,
    stage: job.stage,
    stageLabel: job.stageLabel,
    result: job.result,
    error: job.error
  });
});

setInterval(() => {
  const now = Date.now();
  for (const [jobId, job] of generateJobs.entries()) {
    if (now - job.createdAt > JOB_TTL_MS) generateJobs.delete(jobId);
  }
}, 10 * 60 * 1000).unref();

app.post("/deploy-netlify", async (req, res) => {
  try {
    const { filename } = req.body;
    if (!filename) return res.status(400).json({ error: "缺少 filename。" });

    const safeName = path.basename(filename);
    const htmlPath = path.join(OUTPUT_DIR, safeName);
    if (!fs.existsSync(htmlPath)) return res.status(404).json({ error: "找不到这个网页文件。" });

    const token = process.env.NETLIFY_TOKEN;
    if (!token) return res.status(500).json({ error: "缺少 NETLIFY_TOKEN，请检查 .env。" });

    const zip = new AdmZip();
    zip.addLocalFile(htmlPath, "", "index.html");
    zip.addFile("_headers", Buffer.from("/*\n   Content-Type: text/html; charset=utf-8\n ", "utf-8"));

    const createSiteResponse = await fetch("https://api.netlify.com/api/v1/sites", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: `ai-page-${Date.now()}` })
    });
    const siteData = await createSiteResponse.json();
    if (!createSiteResponse.ok) return res.status(500).json({ error: "创建 Netlify 站点失败。" });

    const deployResponse = await fetch(`https://api.netlify.com/api/v1/sites/${siteData.id}/deploys`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/zip" },
      body: zip.toBuffer()
    });
    const deployData = await deployResponse.json();
    if (!deployResponse.ok) return res.status(500).json({ error: "部署到 Netlify 失败。" });

    res.json({
      success: true,
      siteUrl: siteData.ssl_url || siteData.url,
      deployUrl: deployData.deploy_ssl_url || deployData.ssl_url || deployData.url
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error.message || "Netlify 自动部署失败，请检查 Token、网络或 Netlify 账号权限。" });
  }
});

app.listen(PORT, () => {
  console.log(`AI 网页生成器已启动：http://localhost:${PORT}`);
});
