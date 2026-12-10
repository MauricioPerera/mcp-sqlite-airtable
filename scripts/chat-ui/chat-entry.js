import { App as Ks } from "@modelcontextprotocol/ext-apps";
var lf = new Ks({ name: "AgentBase \xB7 Chat", version: "1.0.0" }), OS = document.getElementById("root"), Li, Ri = [], te, We = [], Ee, we, Qe = false, F$, cf, mt = "", on = 0, Gs, re = (e, r, i) => {
  let o = document.createElement(e);
  return r !== void 0 && (o.textContent = r), i && (o.className = i), o;
}, qe = async (e, r = {}) => {
  const context = { generation: on, actor: Li?.id, channel: te?.id };
  const current = () => context.generation === on && context.actor === Li?.id && context.channel === te?.id;
  try {
    const i = await lf.callServerTool({ name: e, arguments: r });
    if (!current()) throw Object.assign(new Error("Respuesta de una vista anterior descartada."), { name: "AbortError" });
    if (i.isError) throw new Error(i.content?.find((o) => o.type === "text")?.text ?? "No se pudo completar.");
    return i;
  } catch (error) {
    if (!current()) throw Object.assign(new Error("Respuesta de una vista anterior descartada."), { name: "AbortError" });
    // A failed read gate cannot certify continued access, including reconnect without an open SSE.
    if (["chat_channels", "chat_messages", "chat_stream_ticket"].includes(e)) clearChannelState();
    throw error;
  }
}, Vi = re("p", "", "status");
Vi.role = "status";
var Mi = async (e) => {
  try {
    Vi.textContent = "", await e();
  } catch (r) {
    if (r.name !== "AbortError") Vi.textContent = r.message;
  }
}, ue = (e, r) => {
  let i = re("button", e);
  return i.onclick = () => Mi(r), i;
}, Zi = re("aside"), Fi = re("main"), mr = re("div", void 0, "feed"), J$ = re("h2"), dt = re("p", "Sin conexi\xF3n", "connection"), pt = re("textarea");
pt.setAttribute("aria-label", "Mensaje del canal");
pt.placeholder = "Escribe para el equipo\u2026";
var uf = re("p"), Qs = re("input");
Qs.placeholder = "ID de identidad a invitar";
Qs.setAttribute("aria-label", "Identidad del miembro");
OS.append(Zi, Fi);
Fi.append(Vi, J$, dt);
var df = re("div", void 0, "toolbar");
df.append(ue("Actualizar una vez", () => Ce()), ue("Papelera", () => (Qe = !Qe, we = void 0, mt = "", pr.value = "", Ce())), ue("Todo el canal", () => (we = void 0, Qe = false, Ce())), ue("Mensajes anteriores", async () => {
  if (!te || !We.length) return;
  F$ = We[0].seq;
  const previous = (await qe("chat_messages", { channelId: te.id, before: F$, limit: 50, ...we ? { parentId: we } : {}, deleted: Qe, ...mt ? { search: mt } : {} })).structuredContent.messages;
  const current = new Set(We.map((message) => message.id));
  We = [...previous.filter((message) => !current.has(message.id)), ...We];
  ff();
}));
var pr = re("input");
pr.placeholder = "Buscar mensajes";
pr.setAttribute("aria-label", "Buscar mensajes");
df.append(pr, ue("Buscar", () => (mt = pr.value, Ce())));
var mf = ue("Enviar", NS);
Fi.append(df, mr, uf, pt, mf, ue("Pedir ayuda a IA", async () => {
  te && (await lf.sendMessage({ role: "user", content: [{ type: "text", text: `Ay\xFAdame con el canal ${te.id} (${te.name}). Lee chat_messages con mis permisos y prop\xF3n un resumen o respuesta. Solicita mi intenci\xF3n antes de publicar mensajes o activar automatismos.` }] }), Vi.textContent = "Solicitud enviada al chat de IA.");
}));
Fi.append(re("h3", "Miembros"), Qs, ue("Invitar", () => q$("add")), ue("Retirar", () => q$("remove")), ue("Ver miembros", async () => {
  let e = (await qe("chat_members", { channelId: te.id })).structuredContent;
  pf.textContent = e.members.map((r) => `${r.name} \xB7 ${r.id}`).join(`
`);
}), ue("Archivar / restaurar canal", async () => {
  await qe("chat_archive_channel", { channelId: te.id, archived: !te.archived }), await Ws();
}));
var pf = re("pre");
Fi.append(pf);
async function q$(e) {
  if (!te) return;
  let r = (await qe("chat_manage_member", { channelId: te.id, userId: Qs.value, action: e })).structuredContent;
  pf.textContent = r.members.map((i) => `${i.name} \xB7 ${i.id}`).join(`
`);
}
function clearChannelState() {
  on++;
  Ee?.close();
  Li = void 0;
  Ri = [];
  Zi.replaceChildren(re("div", "AGENTBASE", "eyebrow"), re("h1", "Chat del equipo"), ue("Actualizar canales", Ws));
  Vi.textContent = "";
  dt.textContent = "Sin acceso verificado. Actualiza los canales para reconectar.";
  te = void 0;
  We = [];
  we = void 0;
  Qe = false;
  mt = "";
  pr.value = "";
  F$ = cf = void 0;
  Gs = void 0;
  posting = void 0;
  editDrafts.clear();
  mr.replaceChildren();
  J$.textContent = "Elige un canal";
  uf.textContent = "";
  pf.textContent = "";
  Qs.value = "";
  pt.value = "";
  pt.disabled = true;
  mf.disabled = true;
}
async function Ws() {
  const snapshot = (await qe("chat_channels")).structuredContent;
  if (Li && Li.id !== snapshot.actor.id) clearChannelState();
  Li = snapshot.actor;
  Ri = snapshot.channels;
  Zi.replaceChildren(re("div", "AGENTBASE", "eyebrow"), re("h1", "Chat del equipo"), re("p", Li.name), re("small", "Canales privados \xB7 mismo MCP"), ue("Actualizar canales", Ws));
  for (const channel of Ri) Zi.append(ue("# " + channel.name + (channel.archived ? " \xB7 archivado" : ""), async () => {
    te = channel;
    we = void 0;
    Qe = false;
    mt = "";
    pr.value = "";
    await Ce();
  }));
  const name = re("input");
  name.placeholder = "Nombre del nuevo canal";
  name.setAttribute("aria-label", "Nombre del nuevo canal");
  const directory = re("pre");
  Zi.append(name, ue("Crear canal", async () => {
    te = (await qe("chat_create_channel", { name: name.value, description: "" })).structuredContent.channel;
    await Ws();
  }), ue("Directorio del equipo", async () => {
    const data = (await qe("chat_directory")).structuredContent;
    directory.textContent = data.users.map((user) => `${user.name} \xB7 ${user.id} \xB7 ${user.identityType}`).join("\n");
  }), directory);
  if (te) {
    const selected = Ri.find((channel) => channel.id === te.id);
    if (selected) {
      te = selected;
      await Ce();
    } else {
      clearChannelState();
      dt.textContent = "Sin acceso al canal.";
    }
  } else if (Ri.length) {
    te = Ri[0];
    await Ce();
  }
}
var editDrafts = /* @__PURE__ */ new Map();
var posting;
function draftEditor(message, draft, article) {
  const input = re("textarea");
  input.value = draft.body;
  input.disabled = !!draft.saving;
  input.dataset.editMessage = message.id;
  input.setAttribute("aria-label", "Texto de edici\xF3n");
  input.oninput = () => {
    draft.body = input.value;
  };
  if (message.version !== draft.version) article.append(re("p", "El mensaje cambi\xF3 mientras editabas. Tu borrador se conserva; revisa la versi\xF3n actual antes de guardar.", "conflict"));
  const save = ue(draft.saving ? "Guardando edici\xF3n\u2026" : "Guardar edici\xF3n", async () => {
    if (draft.saving) return;
    const submitted = draft.body;
    draft.saving = true;
    ff();
    try {
      const saved = await qe("chat_change_message", { messageId: message.id, expectedVersion: draft.version, operation: "edit", body: submitted });
      if (editDrafts.get(message.id) === draft) {
        if (draft.body === submitted) editDrafts.delete(message.id);
        else if (saved.structuredContent?.message?.version) draft.version = saved.structuredContent.message.version;
      }
      await Ce();
    } finally {
      draft.saving = false;
      if (te?.id === draft.channelId && editDrafts.get(message.id) === draft) ff();
    }
  });
  const cancel = ue("Cancelar edici\xF3n", () => {
    editDrafts.delete(message.id);
    ff();
  });
  save.disabled = cancel.disabled = !!draft.saving;
  article.append(input, save, cancel);
}
function ff() {
  const active = document.activeElement, focused = active?.dataset?.editMessage, selection = focused ? [active.selectionStart, active.selectionEnd] : void 0;
  pr.disabled = Qe;
  pt.disabled = !te || Qe || !!te.archived;
  mf.disabled = pt.disabled || Boolean(posting);
  J$.textContent = te ? "# " + te.name + (Qe ? " \xB7 Papelera" : we ? " \xB7 Hilo" : "") : "Elige un canal";
  mr.replaceChildren();
  const rendered = /* @__PURE__ */ new Set();
  for (const message of We) {
    const article = re("article");
    article.dataset.messageId = message.id;
    article.append(re("strong", message.authorName + " \xB7 " + (message.origin === "assistant" ? "Asistente" : "Interfaz")), re("small", new Date(message.created_at).toLocaleString() + " \xB7 v" + message.version + (message.parent_id ? " \xB7 respuesta" : "")), re("p", message.deleted_at ? "Mensaje eliminado" : message.body));
    if (!message.deleted_at) {
      article.append(ue("Responder", async () => {
        we = message.parent_id ?? message.id;
        uf.textContent = "Respondiendo a " + message.authorName;
        await Ce();
      }));
      if (message.author_id === Li.id) {
        const draft = editDrafts.get(message.id);
        if (draft) {
          draftEditor(message, draft, article);
          rendered.add(message.id);
        } else article.append(ue("Editar", () => {
          editDrafts.set(message.id, { body: message.body, version: message.version, channelId: te.id });
          ff();
        }));
      }
    }
    if (message.author_id === Li.id || te.owner_id === Li.id) article.append(ue(message.deleted_at ? "Restaurar" : "Eliminar", async () => {
      await qe("chat_change_message", { messageId: message.id, expectedVersion: message.version, operation: message.deleted_at ? "restore" : "delete" });
      await Ce();
    }));
    mr.append(article);
  }
  for (const [id, draft] of editDrafts) if (draft.channelId === te?.id && !rendered.has(id)) {
    const warning = re("section", void 0, "conflict");
    warning.append(re("p", "Edici\xF3n pendiente: el mensaje se elimin\xF3 o ya no aparece en esta vista. Tu borrador se conserva."));
    const input = re("textarea");
    input.value = draft.body;
    input.disabled = !!draft.saving;
    input.dataset.editMessage = id;
    input.setAttribute("aria-label", "Borrador pendiente");
    input.oninput = () => {
      draft.body = input.value;
    };
    const copy = ue("Pasar borrador al compositor", () => {
      pt.value = draft.body;
    }), discard = ue("Descartar borrador", () => {
      editDrafts.delete(id);
      ff();
    });
    copy.disabled = discard.disabled = !!draft.saving;
    warning.append(input, copy, discard);
    mr.append(warning);
  }
  if (focused) {
    const editor = [...mr.querySelectorAll("textarea[data-edit-message]")].find((input) => input.dataset.editMessage === focused);
    if (editor) {
      editor.focus({ preventScroll: true });
      editor.setSelectionRange(...selection);
    }
  }
  mr.scrollTop = mr.scrollHeight;
  uf.textContent = we ? "Respondiendo en un hilo." : "Mensaje nuevo en el canal.";
}
async function NS() {
  if (!te || Qe || te.archived || posting) return;
  const body = pt.value;
  if (!body.trim()) return;
  const fingerprint = JSON.stringify([te.id, we, body]);
  if (Gs?.fingerprint !== fingerprint) Gs = { fingerprint, id: crypto.randomUUID() };
  const request = Gs;
  const pending = { request };
  posting = pending;
  mf.disabled = true;
  try {
    await qe("chat_post_user", { channelId: te.id, body, clientMessageId: request.id, ...we ? { parentId: we } : {} });
    if (Gs === request) Gs = void 0;
    if (pt.value === body) pt.value = "";
  } finally {
    if (posting === pending) {
      posting = void 0;
      mf.disabled = pt.disabled || !te;
    }
  }
}
async function Ce() {
  if (!te) return;
  let e = ++on;
  Ee?.close();
  let r = te.id, i = (await qe("chat_messages", { channelId: r, limit: 100, ...we ? { parentId: we } : {}, deleted: Qe, ...mt ? { search: mt } : {} })).structuredContent;
  if (e === on) {
    if (We = i.messages, cf = i.cursor, ff(), te.archived) {
      dt.textContent = "Canal archivado \xB7 solo lectura";
      return;
    }
    await AS(e, r);
  }
}
async function AS(generation, channelId) {
  const current = () => generation === on && te?.id === channelId;
  try {
    const ticket = await qe("chat_stream_ticket", { channelId, cursor: cf });
    if (!current()) return;
    const source = new EventSource(ticket._meta.streamUrl);
    Ee = source;
    dt.textContent = "Conectando por SSE\u2026";
    source.addEventListener("ready", () => {
      if (current()) dt.textContent = "En vivo \xB7 SSE \xB7 sin polling";
    });
    source.addEventListener("message", (event) => {
      if (!current()) return;
      const occurrence = JSON.parse(event.data), message = occurrence.data.after;
      cf = occurrence.cursor;
      We = We.filter((row) => row.id !== message.id);
      if (!!message.deleted_at === Qe && (!we || message.parent_id === we) && (!mt || message.body?.toLowerCase().includes(mt.toLowerCase()))) We.push(message);
      We.sort((a, b) => a.seq - b.seq);
      ff();
      dt.textContent = "Mensaje recibido en vivo \xB7 " + occurrence.eventId;
    });
    source.addEventListener("revoked", () => {
      if (!current()) return;
      clearChannelState();
      dt.textContent = "Acceso revocado o canal archivado.";
    });
    for (const kind of ["renew", "reset"]) source.addEventListener(kind, () => {
      if (current()) {
        source.close();
        Mi(() => Ce());
      }
    });
    source.onerror = () => {
      if (!current()) return;
      source.close();
      dt.textContent = "Reconectando tras interrupci\xF3n\u2026";
      setTimeout(() => {
        if (current()) Mi(() => Ce());
      }, 2e3);
    };
  } catch (error) {
    if (current() && error.name !== "AbortError") dt.textContent = error.message;
  }
}
await lf.connect();
await Mi(Ws);
