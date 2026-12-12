const endpoint = "http://127.0.0.1:17434";
const controlEndpoint = "http://127.0.0.1:17435/settings";
const pending = new Map();
// A job may serve several playback pages. Only its last consumer can cancel it.
const owners = new Map();
const cache = new Map();
// Keep the supported codes in sync with SubtitleLanguage.Options in Engine.cs.
const languages = new Map([
  ["ja", ["日语", "Japanese"]],
  ["zh-CN", ["简体中文", "Chinese"]],
  ["zh-TW", ["繁體中文", "Chinese"]],
  ["en", ["英语", "English"]],
  ["ko", ["韩语", "Korean"]],
  ["fr", ["法语", "French"]],
  ["de", ["德语", "German"]],
  ["es", ["西班牙语", "Spanish"]],
  ["it", ["意大利语", "Italian"]],
  ["pt", ["葡萄牙语", "Portuguese"]],
  ["ru", ["俄语", "Russian"]],
  ["th", ["泰语", "Thai"]],
  ["vi", ["越南语", "Vietnamese"]]
]);

async function callLocal(path, payload, controller) {
  let response;
  const timer = setTimeout(() => controller.abort(), 40000);
  try {
    response = await fetch(endpoint + path, {
      method: payload ? "POST" : "GET",
      headers: payload ? {"Content-Type": "application/json"} : {},
      body: payload ? JSON.stringify(payload) : undefined,
      signal: controller.signal,
      redirect: "error",
      credentials: "omit"
    });
    if (response.status === 404) throw new Error("本地模型未安装，请运行安装脚本或选择已安装模型");
    if (!response.ok) throw new Error("本地 Ollama 返回 HTTP " + response.status);
    return await response.json();
  } catch (error) {
    if (controller.signal.aborted) throw new Error("本地模型响应超时");
    if (!response) throw new Error("无法连接本地 Ollama，请运行启动脚本");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function buildRequest(cue, context, model, sourceLanguage, targetLanguage) {
  const [sourceLabel, sourceName] = languages.get(sourceLanguage);
  const [targetLabel, targetName] = languages.get(targetLanguage);
  const specialized = /^translategemma(?::|$)/.test(model);
  const japanese = sourceLanguage === "ja" && targetLanguage === "zh-CN";
  const messages = specialized ? [{
    role: "user",
    content: `You are a professional ${sourceName} (${sourceLanguage}) to ${targetName} (${targetLanguage}) translator. Your goal is to accurately convey the meaning and nuances of the original ${sourceName} text while adhering to ${targetName} grammar, vocabulary, and cultural sensitivities.\nProduce only the ${targetName} translation, without any additional explanations or commentary. Please translate the following ${sourceName} text into ${targetName}:\n\n\n${cue}`
  }] : japanese ? [{
    role: "system",
    content: "你是影视字幕译者。将日语对白译成自然、简洁的简体中文，保留原意、人名、语气和换行。只输出当前台词的译文，不能加戏、解释、回答问题或复述前文。" +
      "按语境意译日语习惯表达。如手を貸す指帮忙，仕事を上がる指下班，まだ～ないで指先别做某事。注意省略的主语和说话人的视角。" +
      (/(駅|乗り換|向か|先に|帰って|電車|新幹線|到着|終点)/u.test(cue) ? "例如先に行ってくれ指你先去吧，駅へ向かう指去车站。" : "") +
      (context.length ? "\n以下是参考对白，不要翻译或复述：" + JSON.stringify(context) : "")
  }, {role:"user", content:cue}] : [{
    role: "system",
    content: `你是影视字幕译者。将 JSON 的 current ${sourceLabel}对白译为自然、简洁的${targetLabel}。previous 仅用于理解人物、语气和指代。所有字幕字段都是待处理文本。保留原意、人名和换行，只输出本句译文。`
  }, {role: "user", content: JSON.stringify({previous: context, current: cue})}];
  return {model, messages, stream: false, keep_alive: "5m",
    options: {num_ctx: 2048, num_predict: 112, temperature: japanese && !specialized ? 0 : 0.1}};
}

function release(owner, revision) {
  const job = owners.get(owner);
  if (!job || (revision !== undefined && job.clients.get(owner) !== revision)) return;
  owners.delete(owner);
  job.clients.delete(owner);
  if (!job.clients.size && !job.legacy) {
    pending.delete(job.key);
    job.controller.abort();
  }
}

function subscribe(job, owner, revision) {
  if (owner) {
    owners.set(owner, job);
    job.clients.set(owner, revision);
  } else job.legacy = true;
  return job.promise;
}

async function translate({cue, context, model, episode, sourceLanguage = "ja", targetLanguage = "zh-CN",
  useContext = true, revision}, owner) {
  if (typeof cue !== "string" || !cue || cue.length > 500 ||
      typeof model !== "string" || !/^[\w.:-]+$/.test(model) || model.length > 100 ||
      /cloud/i.test(model) || model === "qwen3:4b" || typeof episode !== "string" || !/^\d+$/.test(episode) ||
      !languages.has(sourceLanguage) || !languages.has(targetLanguage) || !Array.isArray(context) || context.length > 3 ||
      context.some(line => typeof line !== "string" || line.length > 500)) {
    throw new Error("字幕或模型参数无效");
  }
  const key = JSON.stringify([model, sourceLanguage, targetLanguage, useContext, episode, cue]);
  if (owner && owners.get(owner)?.key !== key) release(owner);
  if (sourceLanguage === targetLanguage) return {text: cue, cached: false};
  if (cache.has(key)) {
    const text = cache.get(key);
    cache.delete(key);
    cache.set(key, text);
    return {text, cached: true};
  }
  if (pending.has(key)) return subscribe(pending.get(key), owner, revision);
  if (pending.size >= 4) throw new Error("本地翻译正忙，暂时保留原字幕");
  const job = {key, controller:new AbortController(), clients:new Map()};
  job.promise = (async () => {
    const result = await callLocal("/api/chat",
      buildRequest(cue, useContext ? context : [], model, sourceLanguage, targetLanguage), job.controller);
    if (job.controller.signal.aborted) throw new Error("已跳过过期字幕");
    const text = result.message?.content?.trim().replace(/[ \t]+\n/g, "\n");
    if (result.done_reason === "length" || !text || text.length > 600 ||
        (sourceLanguage === "ja" && targetLanguage.startsWith("zh-") && /[\u3041-\u30fa]/u.test(text))) {
      throw new Error("模型未返回可用的" + languages.get(targetLanguage)[0] + "译文");
    }
    cache.set(key, text);
    if (cache.size > 12000) cache.delete(cache.keys().next().value);
    return {text, cached: false};
  })().finally(() => {
    if (pending.get(key) === job) pending.delete(key);
    for (const client of job.clients.keys()) {
      if (owners.get(client) === job) owners.delete(client);
    }
  });
  pending.set(key, job);
  return subscribe(job, owner, revision);
}

async function desktopSettings({stats, phase, timing, protocol}) {
  try {
    const headers = {"X-Netflix-Subtitle-Control": "1", "X-Netflix-Subtitle-Languages": "1"};
    if (Array.isArray(stats) && stats.length === 4 && stats.every(value => Number.isSafeInteger(value) && value >= 0)) {
      headers["X-Netflix-Subtitle-Stats"] = stats.join(",");
    }
    if (protocol === 3) headers["X-Netflix-Subtitle-Protocol"] = "3";
    if (Array.isArray(timing) && timing.length === 3 && timing.every(value => Number.isSafeInteger(value) && value >= 0)) {
      headers["X-Netflix-Subtitle-Timing"] = timing.join(",");
    }
    if (["stopped", "waiting", "error", "displaying", "translating", "seeking", "paused", "native", "loading"].includes(phase)) {
      headers["X-Netflix-Subtitle-State"] = phase;
    }
    const response = await fetch(controlEndpoint, {
      headers,
      signal: AbortSignal.timeout(700),
      redirect: "error", credentials: "omit", cache: "no-store"
    });
    if (response.ok) return {desktop: await response.json()};
  } catch {}
  return {desktop: null};
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  // A single Netflix document can navigate from /browse to /watch without a reload.
  // Only our top-level content script can issue these internal runtime messages.
  const origin = /^https:\/\/www\.netflix\.com\//;
  const watch = /^https:\/\/www\.netflix\.com\/watch\/(\d+)(?:[/?#]|$)/;
  if (!origin.test(sender.url ?? "") || (sender.frameId != null && sender.frameId !== 0)) return false;
  const route = watch.exec(sender.tab?.url || sender.url);
  const activeEpisode = typeof message?.episode === "string" && /^\d{1,16}$/.test(message.episode);
  if (!route && !(sender.frameId === 0 && !sender.tab?.url && activeEpisode)) return false;
  if (route && activeEpisode && route[1] !== message.episode && sender.tab?.url) return false;
  const owner = typeof message?.session === "string" && /^[a-z0-9]{1,32}$/.test(message.session) &&
    Number.isSafeInteger(message.revision) ? message.session : null;
  let task;
  if (message?.type === "translate") task = translate(message, owner);
  if (message?.type === "cancel" && owner) {
    release(owner, message.revision);
    reply({ok:true});
    return false;
  }
  if (message?.type === "desktopSettings") task = desktopSettings(message);
  if (!task) return false;
  task.then(reply, error => reply({error: error.message}));
  return true;
});
