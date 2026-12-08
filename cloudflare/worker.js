// FileHub Worker — copy this entire file into the Cloudflare Worker editor.
// Binding: FILEHUB_KV. Secrets: FILEHUB_WORKER_TOKEN, GITHUB_TOKEN,
// TELEGRAM_BOT_TOKEN, TELEGRAM_OWNER_ID, TELEGRAM_WEBHOOK_SECRET.

const REPO = "Lucas25Pedrosa/FileHub";
const BRANCH = "main";
const WORKFLOW = "transfer.yml";
const JOB_TTL = 7 * 86400;
const CONFIRM_TTL = 600;
const RESULT_TTL = 7 * 86400;
const FILE_TTL = 30 * 86400;
const MAX_BYTES = 1900 * 1024 * 1024;
const DRIVE_FILE_LIMIT = 250000000;
const encoder = new TextEncoder();

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
  });
}

function same(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const x = encoder.encode(a), y = encoder.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    diff |= (x[i] || 0) ^ (y[i] || 0);
  }
  return diff === 0;
}

function owner(env) {
  const id = Number(env.TELEGRAM_OWNER_ID);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error("owner_config");
  return id;
}

function runnerAuthorized(request, env) {
  return Boolean(env.FILEHUB_WORKER_TOKEN) &&
    same(request.headers.get("Authorization"), "Bearer " + env.FILEHUB_WORKER_TOKEN);
}

function webhookAuthorized(request, env) {
  return same(request.headers.get("X-Telegram-Bot-Api-Secret-Token"), env.TELEGRAM_WEBHOOK_SECRET);
}

// Keep custom emoji IDs as strings to preserve precision.
const CUSTOM_EMOJI = Object.freeze({
  "🛡️": "5251203410396458957",
  "⏳": "5386367538735104399",
  "⌛": "5386367538735104399",
  "✅": "5206607081334906820",
  "✔️": "5206607081334906820",
  "🟢": "5206607081334906820",
  "❌": "5210952531676504517",
  "🔴": "5210952531676504517",
  "⚠️": "5447644880824181073",
  "🟡": "5447644880824181073",
  "🔐": "5197288647275071607",
  "🌐": "5447410659077661506",
  "☁️": "5447410659077661506",
  "📦": "5834471698748937179",
  "📁": "5834471698748937179",
  "🗑️": "5445267414562389170",
  "⏱️": "5262540380301191210",
  "🗄️": "5053064706332297225",
  "⚙️": "5341715473882955310",
  "📅": "5274055917766202507"
});
const CUSTOM_EMOJI_RE = new RegExp(Object.keys(CUSTOM_EMOJI).sort((a,b) => b.length-a.length).join("|"), "gu");

function emojiEntities(text) {
  return Array.from(text.matchAll(CUSTOM_EMOJI_RE), match => ({
    type: "custom_emoji",
    offset: match.index,
    length: match[0].length,
    custom_emoji_id: CUSTOM_EMOJI[match[0]]
  }));
}

async function tg(env, method, body) {
  const entities = typeof body.text === "string" && !body.parse_mode && !body.entities
    ? emojiEntities(body.text) : [];
  const request = async payload => {
    const res = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/" + method, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    return { res, data: await res.json() };
  };
  let { res, data } = await request(entities.length ? { ...body, entities } : body);
  const unchanged = () => method === "editMessageText" && res.status === 400 &&
    /message is not modified/i.test(data.description || "");
  if (unchanged()) return true;
  // Retry only an explicit rejected 400 request; avoid duplicate sends on timeouts.
  if (entities.length && res.status === 400) {
    ({ res, data } = await request(body));
    if (unchanged()) return true;
  }
  if (!res.ok || !data.ok) throw new Error("telegram_" + method);
  return data.result;
}

async function send(env, text, extra = {}) {
  return tg(env, "sendMessage", { chat_id: owner(env), text, ...extra });
}

async function notify(env, messageId, text) {
  if (messageId) {
    try {
      await tg(env, "editMessageText", { chat_id: owner(env), message_id: messageId, text });
      return;
    } catch (_) {}
  }
  await send(env, text);
}

function validMessageId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function safeName(value) {
  if (typeof value !== "string" || !/\.ipa$/i.test(value)) return null;
  const name = value.split(/[\\/]/).pop().replace(/[\x00-\x1f\x7f]/g, "_");
  return name.length > 4 && name.length <= 220 ? name : null;
}

function documentName(value) {
  if (typeof value !== "string") return null;
  const name = value.trim();
  return name && name !== "." && name !== ".." && name.length <= 220 &&
    encoder.encode(name).length <= 240 && !/[\/\\\x00-\x1f\x7f]/.test(name) ? name : null;
}
function documentDetails(msg) {
  if (!msg?.document || !validMessageId(msg.message_id)) return null;
  const doc = msg.document;
  const name = documentName(doc.file_name || ("arquivo_" + msg.message_id));
  if (!name || !Number.isSafeInteger(doc.file_size) ||
      doc.file_size <= 0 || doc.file_size > MAX_BYTES) return null;
  return {message_id:msg.message_id,name,size:doc.file_size};
}
const driveId = v => typeof v === "string" && /^[A-Za-z0-9_-]+$/.test(v);
const hashValid = v => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const resultName = v => typeof v === "string" && v.length > 0 && v.length <= 240 &&
  v !== "." && v !== ".." && !/[\/\\\x00-\x1f\x7f]/.test(v);
const physicalFile = f => Boolean(f && resultName(f.name) &&
  Number.isSafeInteger(f.size) && f.size > 0 && driveId(f.drive_id) && hashValid(f.sha256));
function splitProduct(f) {
  if (!f || f.split !== true || !resultName(f.name) || !hashValid(f.sha256) ||
      !Number.isSafeInteger(f.size) || f.size <= DRIVE_FILE_LIMIT ||
      !driveId(f.folder_id) || !resultName(f.folder_name) ||
      !f.folder_name.startsWith("split_" + f.sha256 + "_") ||
      !Array.isArray(f.parts) || f.parts.length < 2 || f.parts.length > 100 ||
      f.parts.length !== Math.ceil(f.size / DRIVE_FILE_LIMIT) ||
      !physicalFile(f.manifest) || f.manifest.name !== "manifest.json" ||
      f.manifest.size > DRIVE_FILE_LIMIT || !physicalFile(f.checksums) ||
      f.checksums.name !== "SHA256SUMS.txt" || f.checksums.size > DRIVE_FILE_LIMIT) return false;
  const ids = new Set([f.manifest.drive_id, f.checksums.drive_id]);
  if(ids.size !== 2) return false;
  let total=0;
  for(let i=0;i<f.parts.length;i++) {
    const p=f.parts[i];
    if(!physicalFile(p) || p.index !== i+1 ||
      p.name !== "part" + String(i+1).padStart(3,"0") ||
      p.size !== Math.min(DRIVE_FILE_LIMIT, f.size-total) || ids.has(p.drive_id)) return false;
    ids.add(p.drive_id);
    total+=p.size;
  }
  return total===f.size;
}
function validProduct(f, splitEnabled) {
  if (f?.split === true) return splitEnabled && splitProduct(f);
  return physicalFile(f) && (!splitEnabled || f.size <= DRIVE_FILE_LIMIT);
}
function productText(f) {
  return "📦 " + f.name + " — " + sizeText(f.size) +
    (f.split ? "\n   " + f.parts.length + " partes • SHA-256 verificado • manifest.json" : "");
}
function sizeText(n) {
  return Number.isFinite(n) ? (n / 1048576).toFixed(2) + " MiB" : "—";
}

function fileKey(id) {
  return "ipa:" + String(id).padStart(20, "0");
}

async function recordFile(env, file) {
  if (!validMessageId(file.message_id) || !safeName(file.name) ||
      !Number.isSafeInteger(file.size) || file.size <= 0 || file.size > MAX_BYTES) {
    throw new Error("invalid_file");
  }
  const data = { message_id: file.message_id, name: safeName(file.name), size: file.size };
  await env.FILEHUB_KV.put(fileKey(data.message_id), JSON.stringify(data), {
    expirationTtl: FILE_TTL, metadata: data
  });
}

async function recentFiles(env, count = 2) {
  const cutoff = Number(await env.FILEHUB_KV.get("selection:cutoff")) || 0;
  let cursor, files = [];
  do {
    const page = await env.FILEHUB_KV.list({ prefix: "ipa:", limit: 1000, ...(cursor ? { cursor } : {}) });
    for (const key of page.keys) {
      if (key.metadata && validMessageId(key.metadata.message_id) && key.metadata.message_id > cutoff) files.push(key.metadata);
    }
    files.sort((a, b) => b.message_id - a.message_id);
    files = files.slice(0, count);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return files;
}

async function jobId(env, updateId) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(env.FILEHUB_WORKER_TOKEN),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const data = await crypto.subtle.sign("HMAC", key, encoder.encode("telegram:" + updateId));
  return Array.from(new Uint8Array(data), x => x.toString(16).padStart(2, "0")).join("");
}

async function dispatch(env, id) {
  const res = await fetch("https://api.github.com/repos/" + REPO +
      "/actions/workflows/" + WORKFLOW + "/dispatches", {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + env.GITHUB_TOKEN,
      "Accept": "application/vnd.github+json",
      "Content-Type": "application/json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "FileHub-Worker"
    },
    body: JSON.stringify({ ref: BRANCH, inputs: { job_id: id } })
  });
  return res.status;
}

async function startJob(env, update, msg, operation, details, confirmedId = null, original = null) {
  const id = confirmedId || await jobId(env, update.update_id);
  const existing = await env.FILEHUB_KV.get("job:" + id, "json");
  if (existing) return;
  const grouped = ["multiple", "inspect", "extract", "compare"].includes(operation);
  const titles = {
    multiple: "⏳ Envio de dois IPAs ao Google Drive solicitado.",
    inspect: "⏳ Análise técnica solicitada.",
    extract: "⏳ Extração técnica solicitada.",
    compare: "⏳ Comparação técnica solicitada."
  };
  // Telegram progress messages must remain editable; remove the reply keyboard separately.
  if (confirmedId) await send(env, "✅ Operação confirmada.", { reply_markup: { remove_keyboard: true } });
  const progress = await send(env, operation === "storage" ? "⏳ Consultando armazenamento do Google Drive." : original
    ? "⏳ Repetindo /" + operation + " com os dados originais."
    : grouped
    ? titles[operation] + "\n" + details.files.map(f => f.name).join("\n")
    : ["ipa","upload"].includes(operation)
      ? "⏳ Upload ao Google Drive solicitado.\n" + details.name + "\n" + sizeText(details.size)
      : "⏳ Importação de IPA solicitada.\nO arquivo será enviado aqui no Telegram.");
  const job = {
    operation, chat_id: owner(env), progress_id: progress.message_id, created_at: Date.now(),
    ...(original ? { ...original, collection_id: original.collection_id || details.original_id } : operation === "storage" ? {} : grouped ? { message_ids: details.files.map(f => f.message_id) } :
      { message_id: details.message_id, ...(operation === "link" ? { url: details.url } :
        { name: details.name, size: details.size }) })
  };
  // Retry must retain only source inputs, never the original status message or timestamp.
  job.operation = operation;
  job.chat_id = owner(env);
  job.progress_id = progress.message_id;
  job.created_at = Date.now();
  job.split_version = 1; // New runner result format; older jobs remain compatible.
  await env.FILEHUB_KV.put("job:" + id, JSON.stringify(job), { expirationTtl: JOB_TTL,
    metadata: {created_at: job.created_at, operation} });
  // Never put URLs, Telegram IDs or file names into public Actions inputs.
  let status;
  try { status = await dispatch(env, id); }
  catch (_) { status = 0; }
  if (status < 200 || status >= 300) {
    const uncertain = status === 0 || status >= 500;
    const text = uncertain
      ? "⚠️ Não foi possível confirmar o início da operação. Confira o Actions antes de repetir."
      : "❌ GitHub recusou a operação (HTTP " + status + "). Verifique o token e as permissões.";
    if (!uncertain) {
      await env.FILEHUB_KV.put("result:" + id, JSON.stringify({ ok: false, error: "dispatch", finished_at: Date.now() }),
        { expirationTtl: RESULT_TTL });
    }
    await notify(env, progress.message_id, text);
  }
}

function selectionText(operation, files) {
  return "📦 " + (operation === "multiple" ? "Enviar os dois IPAs ao Drive" : "Comparar dois IPAs") +
    "\n\n1. Referência\n" + files[0].name + "\n" + sizeText(files[0].size) +
    "\n\n2. Comparado\n" + files[1].name + "\n" + sizeText(files[1].size) +
    "\n\n⚠️ Confirme em até 10 minutos. A seleção fica fixa.";
}

function confirmationKeyboard(code) {
  // A reply keyboard sends normal message updates, so the existing webhook stays compatible.
  return { keyboard: [[{text: "/confirm " + code}], [{text: "/invert " + code}, {text: "/cancel " + code}]],
    resize_keyboard: true, one_time_keyboard: true };
}

async function requestSelection(env, update, operation, files) {
  const id = await jobId(env, update.update_id);
  const code = id.slice(0, 16);
  const key = "pending:" + code;
  if (await env.FILEHUB_KV.get("job:" + id)) return;
  const existing = await env.FILEHUB_KV.get(key, "json");
  if (existing) return;
  await env.FILEHUB_KV.put(key, JSON.stringify({id, operation, files, expires: Date.now()+CONFIRM_TTL*1000}),
    {expirationTtl: CONFIRM_TTL});
  await send(env, selectionText(operation, files), {reply_markup: confirmationKeyboard(code)});
}

async function confirmation(env, update, msg, command, arg) {
  const code = arg.trim().toLowerCase();
  const remove = {reply_markup:{remove_keyboard:true}};
  if (!/^[a-f0-9]{16}$/.test(code)) {
    await send(env, "⚠️ Use os botões da confirmação ou solicite novamente /multiple ou /compare.", remove);
    return;
  }
  const key = "pending:" + code;
  const pending = await env.FILEHUB_KV.get(key, "json");
  const cutoff = Number(await env.FILEHUB_KV.get("selection:cutoff")) || 0;
  if (!pending || pending.expires < Date.now() || !["multiple","compare"].includes(pending.operation) || pending.files.some(f => f.message_id <= cutoff)) {
    await send(env, "⚠️ Confirmação expirada ou já utilizada.", remove);
    return;
  }
  if (await env.FILEHUB_KV.get("job:" + pending.id)) {
    await env.FILEHUB_KV.delete(key);
    await send(env, "⚠️ Operação já solicitada.", remove);
    return;
  }
  if (command === "cancel") {
    await env.FILEHUB_KV.delete(key);
    await send(env, "✅ Operação cancelada.", remove);
    return;
  }
  if (command === "invert") {
    const ttl = Math.ceil((pending.expires - Date.now()) / 1000);
    if (ttl < 60) {
      await env.FILEHUB_KV.delete(key);
      await send(env, "⚠️ Confirmação próxima de expirar. Solicite novamente.", remove);
      return;
    }
    pending.files.reverse();
    await env.FILEHUB_KV.put(key, JSON.stringify(pending), {expirationTtl: ttl});
    await send(env, selectionText(pending.operation, pending.files), {reply_markup: confirmationKeyboard(code)});
    return;
  }
  // Confirm the original frozen selection; do not look up newer files.
  await startJob(env, update, msg, pending.operation, {files:pending.files}, pending.id);
  await env.FILEHUB_KV.delete(key);
}

async function recentJobs(env, count = 10) {
  let cursor, rows = [];
  do {
    const page = await env.FILEHUB_KV.list({prefix:"job:",limit:1000,...(cursor?{cursor}:{})});
    for (const key of page.keys) {
      // Legacy jobs have no metadata; fetch these during the migration period.
      const meta = key.metadata || await env.FILEHUB_KV.get(key.name,"json");
      if (meta && Number.isFinite(meta.created_at)) {
        rows.push({id:key.name.slice(4),created_at:meta.created_at,operation:meta.operation});
      }
    }
    rows.sort((a,b)=>b.created_at-a.created_at);
    rows=rows.slice(0,count);
    cursor=page.list_complete?undefined:page.cursor;
  } while(cursor);
  return rows;
}

async function jobState(env, row) {
  const result = await env.FILEHUB_KV.get("result:"+row.id,"json");
  if (result) return {state:result.ok?"success":"failed",result};
  const failed = await env.FILEHUB_KV.get("actions-failure:"+row.id,"json");
  if (failed) return {state:"actions_failed", failed};
  const started = await env.FILEHUB_KV.get("started:"+row.id,"json");
  // Missing callbacks are not proof of failure. Never auto-retry ambiguous jobs.
  const stale = Date.now()-row.created_at > 2*3600*1000;
  return {state:stale?"unknown":started?"running":"queued",started};
}

async function showStatus(env) {
  const jobs=await recentJobs(env);
  if (!jobs.length) { await send(env,"📦 Nenhuma operação recente."); return; }
  const labels={success:"✅ Concluída",failed:"❌ Falhou",running:"⏳ Iniciada pelo runner",
    queued:"⏳ Solicitada",unknown:"⚠️ Sem retorno final",actions_failed:"❌ Actions falhou — transferência não confirmada"};
  const lines=[];
  for(const row of jobs){
    const info=await jobState(env,row);
    const date=new Intl.DateTimeFormat("pt-BR",{dateStyle:"short",timeStyle:"short",timeZone:"America/Fortaleza"}).format(new Date(row.created_at));
    lines.push(labels[info.state]+" — /"+row.operation+"\n📅 "+date+
      (info.result?.destination?"\n📁 "+info.result.destination:"")+
      (info.state==="failed"?"\nCódigo: "+row.id.slice(0,16):"")+
      (info.failed?.run_id?"\nhttps://github.com/"+REPO+"/actions/runs/"+info.failed.run_id:""));
  }
  await send(env,"📦 Últimas operações\n\n"+lines.join("\n\n").slice(0,3800)+"\n\n/status não cancela operações. /retry repete falhas confirmadas.");
}

async function retryJob(env,update,msg,arg){
  const rows=await recentJobs(env,30);
  if(arg && !/^[a-f0-9]{16}$/.test(arg)){await send(env,"Use /retry ou /retry seguido do código mostrado em /status.");return;}
  for(const row of rows){
    if(arg && !row.id.startsWith(arg))continue;
    const info=await jobState(env,row);
    if(info.state!=="failed"){if(arg)break;continue;}
    // If this source already has a newer retry, do not dispatch it again automatically.
    const retried=await env.FILEHUB_KV.get("retried:"+row.id);
    if(retried){if(arg)break;continue;}
    const original=await env.FILEHUB_KV.get("job:"+row.id,"json");
    if(!original || original.chat_id!==owner(env))continue;
    const id=await jobId(env,update.update_id);
    await env.FILEHUB_KV.put("retried:"+row.id,id,{expirationTtl:JOB_TTL});
    // The user explicitly requests the same previously confirmed inputs.
    await startJob(env,update,msg,original.operation,{original_id:row.id},id,original);
    return;
  }
  await send(env,"⚠️ Nenhuma falha confirmada disponível para repetir. Consulte /status.");
}

async function handleUpdate(env, update) {
  const msg = update.message;
  const uid = owner(env);
  // Only the configured owner's private conversation can invoke anything.
  if (!msg || msg.chat?.type !== "private" || msg.chat.id !== uid ||
      msg.from?.id !== uid || msg.from?.is_bot || !validMessageId(msg.message_id) ||
      !Number.isSafeInteger(update.update_id)) return;
  const doc = msg.document;
  if (doc) {
    const file = documentDetails(msg);
    if (!file) {
      await send(env, "❌ Nome ou tamanho inválido (limite de 1.900 MiB).");
      return;
    }
    const last = await env.FILEHUB_KV.get("upload:last", "json");
    if (!last || file.message_id >= last.message_id) {
      await env.FILEHUB_KV.put("upload:last", JSON.stringify(file), {expirationTtl:FILE_TTL});
    }
    const isIPA = Boolean(safeName(file.name));
    const alreadyRegistered = isIPA && await env.FILEHUB_KV.get(fileKey(file.message_id));
    if (isIPA && !alreadyRegistered) await recordFile(env,file);
    if (/^\/upload(?:@[A-Za-z0-9_]+)?$/i.test(String(msg.caption || "").trim())) {
      await startJob(env,update,msg,"upload",file);
      return;
    }
    if (alreadyRegistered) return;
    if (isIPA) {
      await send(env, "✅ IPA registrado\n" + file.name + "\n" + sizeText(file.size) +
        "\nUse /ipa para enviar ao Drive.", { reply_parameters: { message_id: msg.message_id } });
    } else {
      await send(env, "✅ Arquivo registrado\n" + file.name + "\n" + sizeText(file.size) +
        "\nUse /upload para enviar ao Drive.", {reply_parameters:{message_id:msg.message_id}});
    }
    return;
  }
  const text = typeof msg.text === "string" ? msg.text.trim() : "";
  const match = text.match(/^\/([a-z]+)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/i);
  if (!match) return;
  const command = match[1].toLowerCase(), arg = (match[2] || "").trim();
  if (command === "start" || command === "help") {
    try { await syncCommands(env); } catch (_) {} // refresh menu for owner without re-registering webhook
    await send(env, "📁 FileHub\n\nEncaminhe um arquivo para registrá-lo.\n/upload — enviar qualquer documento ao Drive\n/ipa — enviar o último IPA ao Google Drive\n/link URL — baixar um IPA e receber aqui\n/multiple — enviar dois IPAs juntos ao Drive\n/inspect — gerar relatório técnico\n/extract — extrair componentes\n/compare — comparar dois IPAs\n/files — mostrar os dois últimos IPAs\n/status — consultar operações\n/retry — repetir última falha\n/clear — limpar seleção\n/storage — consultar espaço do Drive\n/help — ajuda\n\n🛡️ Acesso restrito ao proprietário.");
  } else if (command === "files") {
    const files = await recentFiles(env);
    await send(env, files.length ? "📁 Últimos IPAs\n\n" + files.map((f, i) =>
      (i + 1) + ". " + f.name + "\n" + sizeText(f.size)).join("\n\n") : "Nenhum IPA registrado.");
  } else if (command === "status") {
    await showStatus(env);
  } else if (command === "retry") {
    await retryJob(env,update,msg,arg);
  } else if (command === "clear") {
    if(arg){await send(env,"Use /clear sem argumentos.");return;}
    // A selection cutoff does not delete Telegram messages, Drive files, or job history.
    const old=Number(await env.FILEHUB_KV.get("selection:cutoff"))||0;
    await env.FILEHUB_KV.put("selection:cutoff",String(Math.max(old,msg.message_id)));
    await send(env,"✅ Seleção limpa. Encaminhe novos arquivos.\nNenhum arquivo foi apagado; operações em andamento continuam.",{reply_markup:{remove_keyboard:true}});
  } else if (command === "storage") {
    if(arg){await send(env,"Use /storage sem argumentos.");return;}
    await startJob(env,update,msg,"storage",{});
  } else if (command === "upload") {
    if (arg) { await send(env,"Use /upload sem argumentos ou como legenda do documento."); return; }
    const reply=msg.reply_to_message;
    const cutoff=Number(await env.FILEHUB_KV.get("selection:cutoff"))||0;
    let file=reply ? documentDetails(reply) : await env.FILEHUB_KV.get("upload:last","json");
    if (!file || file.message_id <= cutoff || !validMessageId(file.message_id) ||
        !documentName(file.name) || !Number.isSafeInteger(file.size) ||
        file.size <= 0 || file.size > MAX_BYTES) {
      await send(env,"Envie um documento ou responda diretamente a ele com /upload.");
      return;
    }
    await startJob(env,update,msg,"upload",file);
  } else if (command === "ipa") {
    if (arg) { await send(env, "Use /ipa sem argumentos."); return; }
    let file;
    const reply = msg.reply_to_message;
    if (reply?.document && validMessageId(reply.message_id)) {
      file = reply.message_id > (Number(await env.FILEHUB_KV.get("selection:cutoff"))||0) ? await env.FILEHUB_KV.get(fileKey(reply.message_id), "json") : null;
      if (!file) { await send(env, "Esse IPA ainda não está registrado. Encaminhe-o novamente."); return; }
    } else {
      [file] = await recentFiles(env, 1);
    }
    if (!file) { await send(env, "Encaminhe um IPA primeiro."); return; }
    await startJob(env, update, msg, "ipa", file);
  } else if (command === "link") {
    let url;
    try {
      url = new URL(arg);
      if (arg.length > 3500 || /\s/.test(arg) || url.protocol !== "https:" ||
          url.username || url.password || url.hash || (url.port && url.port !== "443")) throw 0;
    } catch (_) {
      await send(env, "Use /link seguido de um link HTTPS direto para o IPA.");
      return;
    }
    await startJob(env, update, msg, "link", { message_id: msg.message_id, url: url.href });
  } else if (["confirm","invert","cancel"].includes(command)) {
    await confirmation(env, update, msg, command, arg);
  } else if (["multiple", "compare"].includes(command)) {
    if (arg) { await send(env, "Use /" + command + " sem argumentos."); return; }
    const files = await recentFiles(env, 2);
    if (files.length !== 2) { await send(env, "⚠️ Registre dois IPAs antes de continuar."); return; }
    await requestSelection(env, update, command, files.reverse());
  } else if (["inspect", "extract"].includes(command)) {
    if (arg) { await send(env, "Use /" + command + " sem argumentos."); return; }
    let file;
    if (msg.reply_to_message?.document && validMessageId(msg.reply_to_message.message_id)) {
      file = msg.reply_to_message.message_id > (Number(await env.FILEHUB_KV.get("selection:cutoff"))||0) ? await env.FILEHUB_KV.get(fileKey(msg.reply_to_message.message_id), "json") : null;
    } else {
      [file] = await recentFiles(env, 1);
    }
    if (!file) { await send(env, "⚠️ Registre um IPA primeiro."); return; }
    await startJob(env, update, msg, command, {files:[file]});
  } else {
    await send(env, "Comando desconhecido. Use /help.");
  }
}

async function complete(env, id, request) {
  const job = await env.FILEHUB_KV.get("job:" + id, "json");
  if (!job) return json({ ok: false, error: "job_not_found" }, 404);
  if (await env.FILEHUB_KV.get("result:" + id)) return json({ ok: true, duplicate: true });
  const body = await request.json();
  if (typeof body?.ok !== "boolean") return json({ ok: false, error: "invalid_result" }, 400);
  let text, destination;
  if (body.ok) {
    const result = body.result;
    if (job.operation === "storage") {
      if (!result || !Number.isSafeInteger(result.usage) || result.usage < 0 ||
          ["limit","usageInDrive","usageInDriveTrash"].some(k=>result[k]!==undefined &&
            (!Number.isSafeInteger(result[k]) || result[k]<0))) return json({ok:false,error:"invalid_quota"},400);
      const gb=n=>(n/1e9).toFixed(2)+" GB";
      text="📦 Armazenamento do Google\n\nUso total: "+gb(result.usage);
      if(result.limit!==undefined && result.limit>0){
        const pct=Math.min(100,Math.round(result.usage/result.limit*100));
        text+="\nLimite: "+gb(result.limit)+"\nDisponível: "+gb(Math.max(0,result.limit-result.usage))+
          "\n\n"+"█".repeat(Math.floor(pct/10))+"░".repeat(10-Math.floor(pct/10))+" "+pct+"%";
      }else text+="\nLimite não informado pelo Google.";
      if(result.usageInDrive!==undefined)text+="\nDrive: "+gb(result.usageInDrive);
      if(result.usageInDriveTrash!==undefined)text+="\nLixeira do Drive: "+gb(result.usageInDriveTrash);
    } else if (["multiple","inspect","extract","compare"].includes(job.operation)) {
      if (!result || !driveId(result.folder_id) ||
          typeof result.folder_path !== "string" || !result.folder_path.startsWith("/" + job.operation + "/") ||
          !result.folder_path.endsWith("/") || /[\x00-\x1f\x7f]/.test(result.folder_path) ||
          result.folder_path.length > 400 || !Array.isArray(result.files) ||
          result.files.length < 1 || result.files.length > 12 ||
          (job.operation === "multiple" && result.files.length !== 2) ||
          result.files.some(f => !validProduct(f, job.split_version === 1))) {
        return json({ok:false,error:"invalid_collection_result"},400);
      }
      const titles = {multiple:"✅ Dois IPAs disponíveis no Google Drive",
        inspect:"✅ Relatório técnico concluído",extract:"✅ Extração concluída",
        compare:"✅ Comparação técnica concluída"};
      destination = result.folder_path;
      text = titles[job.operation] + "\n\n📁 Caminho: " + result.folder_path +
        "\n\n" + result.files.map(productText).join("\n") +
        "\n\nhttps://drive.google.com/drive/folders/" + result.folder_id;
      if (job.operation === "multiple" && Array.isArray(result.apps) && result.apps.length === 2 &&
          (result.apps[0].version !== result.apps[1].version ||
           result.apps[0].bundle_id !== result.apps[1].bundle_id)) {
        text += "\n\n⚠️ Versões ou Bundle IDs diferentes; confira antes da análise.";
      }
    } else {
    if (!result || !(job.operation === "upload" ? documentName(result.name) : safeName(result.name)) || !Number.isSafeInteger(result.size) ||
        result.size <= 0 || result.size > MAX_BYTES || !/^[a-f0-9]{64}$/.test(result.sha256 || "")) {
      return json({ ok: false, error: "invalid_result" }, 400);
    }
    if (job.operation === "link") {
      if (result.chat_id !== owner(env) || !validMessageId(result.message_id)) {
        return json({ ok: false, error: "invalid_message" }, 400);
      }
      await recordFile(env, result);
      text = "✅ IPA importado e registrado\n" + result.name + "\n" + sizeText(result.size) +
        "\nDisponível aqui no Telegram.";
    } else if (["ipa","upload"].includes(job.operation)) {
      if (!validProduct(result, job.split_version === 1) ||
          (job.operation === "upload" && (result.name !== job.name || result.size !== job.size))) {
        return json({ok:false,error:"invalid_drive_result"},400);
      }
      const root = "/" + job.operation + "/";
      if (result.split) {
        destination = root + result.folder_name + "/";
        text = (result.duplicate ? "✅ Arquivo já existente no Drive" : "✅ Upload concluído") +
          "\n" + productText(result) + "\n📁 Caminho: " + destination +
          "\n🔐 Integridade SHA-256: verificada\n" +
          result.parts.map(p=>p.name+" — "+sizeText(p.size)).join("\n") +
          "\n\nhttps://drive.google.com/drive/folders/" + result.folder_id;
      } else {
        destination = root + result.name;
        text = (result.duplicate ? "✅ Arquivo já existente no Drive" : "✅ Upload concluído") +
          "\n" + result.name + "\n" + sizeText(result.size) + "\n📁 Caminho: " + destination +
          "\nhttps://drive.google.com/file/d/" + result.drive_id + "/view";
      }
    } else return json({ ok: false }, 400);
    }
  } else {
    const error = typeof body.error === "string" && /^[A-Za-z0-9_]{1,80}$/.test(body.error)
      ? body.error : "TransferError";
    text = "❌ Operação não concluída (" + error + ").\nVerifique a execução no GitHub Actions.";
  }
  await env.FILEHUB_KV.put("result:" + id, JSON.stringify({ ok: body.ok, finished_at: Date.now(), ...(destination?{destination}:{}) }),
    { expirationTtl: RESULT_TTL });
  try {
    await notify(env, job.progress_id, text);
    await env.FILEHUB_KV.put("notified:"+id,"1",{expirationTtl:RESULT_TTL});
  } catch (_) {}
  return json({ ok: true });
}

async function actionsFailure(env,id,request) {
  const body=await request.json();
  if(typeof body.run_id!=="string" || !/^[0-9]{1,25}$/.test(body.run_id) ||
      !["failure","cancelled"].includes(body.status)) return json({ok:false},400);
  const job=await env.FILEHUB_KV.get("job:"+id,"json");
  if(!job || job.chat_id!==owner(env)) return json({ok:false},404);
  const previous=await env.FILEHUB_KV.get("actions-failure:"+id,"json");
  if(previous?.run_id===body.run_id && previous.notified) return json({ok:true,duplicate:true});
  const result=await env.FILEHUB_KV.get("result:"+id,"json");
  const link="https://github.com/"+REPO+"/actions/runs/"+body.run_id;
  const title=body.status==="cancelled"?"⚠️ Execução cancelada no GitHub Actions":"❌ Falha no GitHub Actions";
  const text=title+"\n\nComando: /"+job.operation+
    (result?.ok?"\n⚠️ A transferência já foi concluída; houve uma falha posterior no workflow.":
      result?"\nA operação retornou erro. Use /status para verificar ou /retry para repetir uma falha confirmada.":
        "\n⚠️ Não foi possível confirmar o resultado da transferência. Confira o Drive ou Telegram antes de repetir.")+
    "\n\n"+link;
  await env.FILEHUB_KV.put("actions-failure:"+id,JSON.stringify({run_id:body.run_id,status:body.status}),
    {expirationTtl:RESULT_TTL});
  if(result?.ok) await send(env,text);
  else await notify(env,job.progress_id,text);
  await env.FILEHUB_KV.put("actions-failure:"+id,JSON.stringify({run_id:body.run_id,status:body.status,notified:true}),
    {expirationTtl:RESULT_TTL});
  return json({ok:true});
}

async function setup(env, url) {
  owner(env);
  if (!env.FILEHUB_KV || !env.GITHUB_TOKEN || !env.TELEGRAM_BOT_TOKEN ||
      !/^[A-Za-z0-9_-]{16,256}$/.test(env.TELEGRAM_WEBHOOK_SECRET || "")) {
    return json({ ok: false, error: "missing_configuration" }, 400);
  }
  await syncCommands(env);
  await tg(env, "setWebhook", {
    url: url.origin + "/telegram", secret_token: env.TELEGRAM_WEBHOOK_SECRET,
    allowed_updates: ["message"], max_connections: 1, drop_pending_updates: false
  });
  const info = await tg(env, "getWebhookInfo", {});
  return json({ ok: info.url === url.origin + "/telegram", webhook: "configured" },
    info.url === url.origin + "/telegram" ? 200 : 502);
}

async function syncCommands(env) {
  await tg(env, "setMyCommands", { scope: {type:"chat",chat_id:owner(env)}, commands: [
    { command: "ipa", description: "Enviar IPA ao Google Drive" },
    { command: "upload", description: "Enviar qualquer documento ao Drive" },
    { command: "link", description: "Importar IPA de um link" },
    { command: "multiple", description: "Enviar dois IPAs juntos ao Drive" },
    { command: "inspect", description: "Gerar relatório técnico" },
    { command: "extract", description: "Extrair componentes técnicos" },
    { command: "compare", description: "Comparar dois IPAs" },
    { command: "files", description: "Mostrar últimos IPAs" },
    { command: "status", description: "Consultar últimas operações" },
    { command: "retry", description: "Repetir falha confirmada" },
    { command: "clear", description: "Limpar seleção de IPAs" },
    { command: "storage", description: "Consultar armazenamento" },
    { command: "help", description: "Ajuda do FileHub" }
  ]});
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/" && request.method === "GET") return json({ service: "FileHub", version: "1.1.0" });
      if (url.pathname === "/telegram" && request.method === "POST") {
        if (!webhookAuthorized(request, env)) return json({ ok: false }, 403);
        await handleUpdate(env, await request.json());
        return json({ ok: true });
      }
      if (url.pathname === "/setup-webhook" && request.method === "POST") {
        if (!runnerAuthorized(request, env)) return json({ ok: false }, 403);
        return setup(env, url);
      }
      const match = url.pathname.match(/^\/jobs\/([a-f0-9]{64})(\/(?:result|started|failure))?$/);
      if (!match) return json({ ok: false }, 404);
      if (!runnerAuthorized(request, env)) return json({ ok: false }, 403);
      const id = match[1];
      if (match[2] === "/failure" && request.method === "POST") return await actionsFailure(env,id,request);
      if (match[2] === "/started" && request.method === "POST") {
        if (!await env.FILEHUB_KV.get("job:"+id)) return json({ok:false},404);
        const b=await request.json();
        if (!/^[0-9]{1,25}$/.test(b.run_id||"")) return json({ok:false},400);
        await env.FILEHUB_KV.put("started:"+id,JSON.stringify({run_id:b.run_id,at:Date.now()}),{expirationTtl:JOB_TTL});
        return json({ok:true});
      }
      if (match[2] === "/result" && request.method === "POST") return await complete(env, id, request);
      if (!match[2] && request.method === "GET") {
        if (await env.FILEHUB_KV.get("result:" + id)) return json({ ok: false, error: "already_finished" }, 409);
        const job = await env.FILEHUB_KV.get("job:" + id, "json");
        return job ? json(job) : json({ ok: false, error: "job_not_found" }, 404);
      }
      return json({ ok: false }, 405);
    } catch (_) {
      // Never include credentials, input URLs, file names or stack traces in errors.
      return json({ ok: false, error: "internal_error" }, 500);
    }
  }
};
