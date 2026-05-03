const fs = require("fs");
let h = fs.readFileSync("public/index.html", "utf-8");

// ===== 1. Font upgrade =====
h = h.replace(
  'font-family: Arial, "Microsoft YaHei", sans-serif;',
  'font-family: system-ui, -apple-system, "Segoe UI", "PingFang SC", "Noto Sans SC", "Microsoft YaHei", sans-serif;'
);
// Need to handle the body block (contains the font already changed above)
// The body block needs full replacement for breathing bg

// ===== 2. Body background -> breathing =====
const bodyOld = `    body {
      margin: 0;
      min-height: 100vh;
      padding: 36px;
      background:
        radial-gradient(ellipse at 18% 108%, rgba(124, 58, 237, 0.13), transparent 42%),
        radial-gradient(ellipse at 88% 96%, rgba(6, 182, 212, 0.12), transparent 38%),
        linear-gradient(0deg, rgba(255, 255, 255, 0.68), rgba(246, 248, 251, 0) 42%),
        radial-gradient(ellipse at 18% -8%, rgba(124, 58, 237, 0.13), transparent 42%),
        radial-gradient(ellipse at 88% 4%, rgba(6, 182, 212, 0.12), transparent 38%),
        linear-gradient(180deg, rgba(255, 255, 255, 0.68), rgba(246, 248, 251, 0) 42%),
        #f6f8fb;
      color: #111827;
      font-family: Arial, "Microsoft YaHei", sans-serif;
    }`;

const bodyNew = `    body {
      margin: 0;
      min-height: 100vh;
      padding: 36px;
      background: #f6f8fb;
      color: #111827;
      font-family: system-ui, -apple-system, "Segoe UI", "PingFang SC", "Noto Sans SC", "Microsoft YaHei", sans-serif;
    }
    body::before {
      content: "";
      position: fixed;
      inset: -60px;
      z-index: 0;
      pointer-events: none;
      background:
        radial-gradient(ellipse at 18% 108%, rgba(124, 58, 237, 0.13), transparent 42%),
        radial-gradient(ellipse at 88% 96%, rgba(6, 182, 212, 0.12), transparent 38%),
        linear-gradient(0deg, rgba(255, 255, 255, 0.68), rgba(246, 248, 251, 0) 42%),
        radial-gradient(ellipse at 18% -8%, rgba(124, 58, 237, 0.13), transparent 42%),
        radial-gradient(ellipse at 88% 4%, rgba(6, 182, 212, 0.12), transparent 38%),
        linear-gradient(180deg, rgba(255, 255, 255, 0.68), rgba(246, 248, 251, 0) 42%);
      animation: bgBreathe 18s ease-in-out infinite;
    }
    @keyframes bgBreathe {
      0%, 100% { transform: scale(1) translate(0, 0); opacity: 0.8; }
      33% { transform: scale(1.05) translate(12px, -10px); opacity: 1; }
      66% { transform: scale(0.97) translate(-6px, 14px); opacity: 0.75; }
    }`;

if (h.includes(bodyOld)) {
  h = h.replace(bodyOld, bodyNew);
  console.log("1. Body breathing bg: OK");
} else {
  console.log("1. Body breathing bg: SKIP (already patched or not found)");
}

// ===== 3. h1 gradient + icon CSS =====
const h1Old = `    .title { text-align: center; margin-bottom: 28px; }
    h1 { margin: 0 0 10px; font-size: 42px; }`;
const h1New = `    .title { text-align: center; margin-bottom: 28px; }
    .title-icon {
      display: inline-block;
      vertical-align: middle;
      margin-right: 12px;
      margin-top: -6px;
    }
    h1 { margin: 0 0 10px; font-size: 42px; font-weight: 800; letter-spacing: -0.03em; background: linear-gradient(135deg, #7c3aed 0%, #06b6d4 100%); -webkit-background-clip: text; -webkit-text-fill-color: transparent; background-clip: text; }`;
h = h.replace(h1Old, h1New);

// ===== 4. Panel glass morphism =====
const panelOld = `    .panel {
      position: relative;
      background: rgba(255, 255, 255, 0.88);
      border: 1px solid #e6eaf0;
      border-radius: 20px;
      padding: 24px;
      backdrop-filter: blur(10px);
      box-shadow: 0 8px 24px rgba(15, 23, 42, 0.12);
    }`;
const panelNew = `    .panel {
      position: relative;
      background: rgba(255, 255, 255, 0.58);
      border: 1px solid rgba(15, 23, 42, 0.07);
      border-radius: 28px;
      padding: 36px;
      backdrop-filter: blur(36px) saturate(1.4);
      -webkit-backdrop-filter: blur(36px) saturate(1.4);
      box-shadow: calc(0px + var(--sx, 0px)) calc(8px + var(--sy, 0px)) 40px rgba(15, 23, 42, 0.14), calc(0px + var(--sx, 0px)) calc(2px + var(--sy, 0px)) 4px rgba(15, 23, 42, 0.08);
      transform-style: preserve-3d;
      transition: transform 0.6s cubic-bezier(0.16, 1, 0.3, 1), box-shadow 0.6s cubic-bezier(0.16, 1, 0.3, 1);
      will-change: transform;
    }`;
h = h.replace(panelOld, panelNew);

// ===== 5. Container perspective =====
h = h.replace(
  "    .container { max-width: 1200px; margin: auto; }",
  "    .container { max-width: 1200px; margin: auto; perspective: 1200px; }"
);

// ===== 6. textarea:focus simplified + select-trigger:focus =====
const focusOld = `    textarea:focus {
      border-color: #38bdf8;
      background: #fff;
      box-shadow:
        0 0 0 1px rgba(56, 189, 248, 0.6),
        0 6px 18px rgba(15, 23, 42, 0.14);
      transform: translateY(-1px);
    }`;
const focusNew = `    textarea:focus {
      border-color: #7c3aed;
      background: #fff;
      box-shadow: none;
    }
    .select-trigger:focus {
      border-color: #7c3aed;
      background: #fff;
      box-shadow: none;
    }`;
h = h.replace(focusOld, focusNew);

// ===== 7. iframe border-radius + shadow =====
h = h.replace(
  "    iframe {\n      width: 100%;\n      height: 560px;\n      border: 1px solid #e6eaf0;\n      border-radius: 12px;\n      background: #fff;\n      box-shadow: 0 8px 22px rgba(15, 23, 42, 0.12);\n    }",
  "    iframe {\n      width: 100%;\n      height: 560px;\n      border: 1px solid #e6eaf0;\n      border-radius: 14px;\n      background: #fff;\n      box-shadow: calc(0px + var(--sx, 0px)) calc(8px + var(--sy, 0px)) 22px rgba(15, 23, 42, 0.12);\n    }"
);

// ===== 8. Preview address bar CSS =====
h = h.replace(
  "    .preview-dots span:nth-child(3) { background: #34d399; }",
  `    .preview-dots span:nth-child(3) { background: #34d399; }
    .preview-address {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      border-radius: 6px;
      background: rgba(255,255,255,0.7);
      color: #64748b;
      font-size: 11px;
      font-weight: 500;
      letter-spacing: 0.01em;
    }
    .preview-lock { font-size: 10px; opacity: 0.7; }`
);

// ===== 9. Result animation fix =====
h = h.replace(
  "    .result.is-visible { animation: panelIn var(--duration-slow) var(--ease-ios-soft) both; }",
  "    .result.is-visible { animation: panelIn var(--duration-slow) var(--ease-ios-soft); }"
);

// ===== 10. Preview toolbar HTML =====
h = h.replace(
  "          <span>PREVIEW CANVAS</span>",
  '          <div class="preview-address"><span class="preview-lock">🔒</span><span>preview.example.com</span></div>\n          <span>PREVIEW</span>'
);

// ===== 11. h1 SVG icon =====
h = h.replace(
  "      <h1>AI 网页生成器</h1>",
  '      <h1><svg class="title-icon" width="36" height="36" viewBox="0 0 36 36" fill="none"><rect width="36" height="36" rx="10" fill="url(#tg)"/><defs><linearGradient id="tg" x1="0" y1="0" x2="36" y2="36"><stop stop-color="#7c3aed"/><stop offset="1" stop-color="#06b6d4"/></linearGradient></defs><path d="M18 8l2.5 7.5L28 18l-7.5 2.5L18 28l-2.5-7.5L8 18l7.5-2.5L18 8z" fill="#fff" opacity="0.9"/></svg>AI 网页生成器</h1>'
);

console.log("CSS + HTML patches applied");

// ===== 12. Update all remaining box-shadow declarations with calc() =====
const styleStart = h.indexOf("<style>");
const styleEnd = h.indexOf("</style>");
let css = h.substring(styleStart, styleEnd);

// Find all box-shadow values and wrap offsets in calc()
const re = /box-shadow:\s*([^;}]+)/g;
let match;
const replacements = [];
while ((match = re.exec(css)) !== null) {
  const fullMatch = match[0];
  const value = match[1].trim();
  if (value === "none") continue;
  if (fullMatch.includes("calc(")) continue; // already done

  const parts = value.split(/,(?![^(]*\))/);
  let changed = false;
  const newParts = parts.map(part => {
    part = part.trim();
    // Skip glow rings: 0 0 blur...
    if (/^0\s+0\s+/.test(part)) return part;
    if (!/^-?\d/.test(part)) return part;
    const m = part.match(/^(-?\d+\.?\d*)px\s+(-?\d+\.?\d*)px(\s.*)$/);
    if (m) {
      changed = true;
      return "calc(" + m[1] + "px + var(--sx, 0px)) calc(" + m[2] + "px + var(--sy, 0px))" + m[3];
    }
    return part;
  });

  if (changed) {
    const newValue = "box-shadow: " + newParts.join(", ");
    replacements.push({ old: fullMatch, new: newValue });
  }
}

// Apply each replacement (using split+join for replaceAll)
for (const r of replacements) {
  css = css.split(r.old).join(r.new);
}
console.log("Shadow calc() updates: " + replacements.length + " unique patterns");

h = h.substring(0, styleStart) + css + h.substring(styleEnd);

// ===== 13. JS: tilt + shadow + animationend =====
const oldJsEnd = "    reserveModeButtonWidths();\n    renderHistory();\n  </script>";
const newJsEnd = `    reserveModeButtonWidths();
    renderHistory();

    // —— 卡片 3D 倾斜（全屏感应） ——
    const tiltPanels = document.querySelectorAll(".panel");
    const TILT_ANGLE = 2.5;
    const TILT_FALLOFF = 520;

    function updateTilts(mx, my) {
      const gsx = ((mx / window.innerWidth) - 0.5) * 6;
      const gsy = ((my / window.innerHeight) - 0.5) * 6;
      document.documentElement.style.setProperty("--sx", gsx.toFixed(1) + "px");
      document.documentElement.style.setProperty("--sy", gsy.toFixed(1) + "px");

      tiltPanels.forEach(panel => {
        const rect = panel.getBoundingClientRect();
        if (!rect.width) return;
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const dx = mx - cx;
        const dy = my - cy;
        const dist = Math.sqrt(dx * dx + dy * dy);
        const influence = 1 / (1 + dist / TILT_FALLOFF);
        const rx = (dx / rect.width) * TILT_ANGLE * influence * 2;
        const ry = -(dy / rect.height) * TILT_ANGLE * influence * 2;
        panel.style.transform = \`rotateY(\${rx}deg) rotateX(\${ry}deg)\`;
        panel.style.boxShadow =
          \`calc(\${(-rx * 5 + gsx).toFixed(1)}px + var(--sx, 0px)) calc(\${(-ry * 3 + gsy).toFixed(1)}px + var(--sy, 0px)) 48px rgba(15,23,42,\${(0.16 * influence).toFixed(2)}), 0 2px 6px rgba(15,23,42,\${(0.08 * influence).toFixed(2)})\`;
      });
    }

    document.addEventListener("mousemove", (e) => {
      requestAnimationFrame(() => updateTilts(e.clientX, e.clientY));
    });

    result.addEventListener("animationend", () => {
      result.style.opacity = "1";
      result.style.transform = "";
      result.style.filter = "";
    });
  </script>`;

h = h.replace(oldJsEnd, newJsEnd);
console.log("JS: tilt + shadow + animationend added");

// ===== 14. Button-to-progress-bar animation =====
const genOld = `      generateBtn.disabled = true;
      activeHistoryId = null;
      generateBtn.textContent = webSearch.checked ? "搜索并生成中..." : "生成中...";
      loading.style.display = "block";
      showProgress("正在创建生成任务...");
      errorBox.style.display = "none";
      setDeployMessage("");
      result.style.display = "none";
      setBlockRefineMode(false);`;

const genNew = `      generateBtn.disabled = true;
      activeHistoryId = null;
      generateBtn.textContent = webSearch.checked ? "搜索并生成中..." : "生成中...";
      errorBox.style.display = "none";
      setDeployMessage("");
      result.style.display = "none";
      setBlockRefineMode(false);

      // —— 按钮变身进度条动画 ——
      let animDone = false;
      let progressShown = false;
      const btnRect = generateBtn.getBoundingClientRect();
      const clone = generateBtn.cloneNode(true);
      clone.style.cssText = \`
        position: fixed; z-index: 200; pointer-events: none;
        top: \${btnRect.top}px; left: \${btnRect.left}px;
        width: \${btnRect.width}px; height: \${btnRect.height}px;
        border-radius: 14px; margin: 0;
        transform-origin: left center;
        overflow: hidden; white-space: nowrap;
      \`;
      document.body.appendChild(clone);

      progressPanel.style.display = "block";
      progressPanel.style.visibility = "hidden";
      const trackRect = progressBar.parentElement.getBoundingClientRect();
      progressPanel.style.display = "";
      progressPanel.style.visibility = "";

      const dx = trackRect.left - btnRect.left;
      const dy = trackRect.top - btnRect.top + (trackRect.height - btnRect.height) / 2;
      const sx = trackRect.width / btnRect.width;
      const sy = trackRect.height / btnRect.height;

      const flyAnim = clone.animate([
        { transform: "translate(0px, 0px) scale(1, 1)", borderRadius: "14px", opacity: "1", offset: 0 },
        { transform: \`translate(\${dx}px, \${dy}px) scale(\${sx}, \${sy})\`, borderRadius: "999px", opacity: "0.85", offset: 0.4 },
        { transform: \`translate(\${dx}px, \${dy}px) scale(\${sx * 0.04}, \${sy})\`, borderRadius: "999px", opacity: "0.55", offset: 0.75 },
        { transform: \`translate(\${dx}px, \${dy}px) scale(\${sx * 0.04}, \${sy})\`, borderRadius: "999px", opacity: "0", offset: 1 }
      ], {
        duration: 900,
        easing: "cubic-bezier(0.32, 0.72, 0, 1)",
        fill: "forwards"
      });

      const showTimer = setTimeout(() => {
        if (animDone) return;
        progressShown = true;
        showProgress("正在创建生成任务...");
      }, 180);

      flyAnim.onfinish = () => {
        clone.remove();
        animDone = true;
        if (!progressShown) showProgress("正在创建生成任务...");
      };`;

if (h.includes(genOld)) {
  h = h.replace(genOld, genNew);
  console.log("Button animation: OK");
} else {
  console.log("Button animation: SKIP (pattern not found)");
}

// Update catch/finally
const catchOld = `      } catch (err) {
        finishProgress("生成失败，请查看错误信息。");
        errorBox.style.display = "block";
        errorBox.textContent = err.message;
      } finally {
        generateBtn.disabled = false;
        generateBtn.textContent = "生成网页";
        loading.style.display = "none";
      }`;

const catchNew = `      } catch (err) {
        clearTimeout(showTimer);
        if (!animDone) { clone.remove(); animDone = true; }
        finishProgress("生成失败，请查看错误信息。");
        errorBox.style.display = "block";
        errorBox.textContent = err.message;
      } finally {
        clearTimeout(showTimer);
        if (!animDone) { clone.remove(); }
        generateBtn.disabled = false;
        generateBtn.textContent = "生成网页";
        loading.style.display = "none";
      }`;

if (h.includes(catchOld)) {
  h = h.replace(catchOld, catchNew);
  console.log("Catch/finally update: OK");
}

fs.writeFileSync("public/index.html", h);
console.log("All changes written!");

// Verify JS syntax
const s = h.match(/<script>([\s\S]*?)<\/script>/);
if (s) {
  try { new Function(s[1]); console.log("✓ JS syntax OK"); }
  catch(e) { console.log("✗ JS ERROR:", e.message); }
}
