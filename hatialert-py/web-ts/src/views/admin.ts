/* Admin for forest officers: people, villages, warning devices, text messages, system. */
import { api } from "../api";
import { $, fill, h } from "../dom";
import { icon } from "../icons";
import { me, state } from "../state";
import type { AdminStatus, AdminUser, AdminVillage, Device, DeviceKey, DeviceList, Meta, MessageStatus, Outbox, PinReset, Role, TempSecret, VillageImport } from "../types";
import { shell, showErrors, toast } from "../ui";
import { ago, asErr, plural, roleName } from "../util";
import { copy } from "./dashboard";

const ROLES: Role[] = ["villager", "guard", "officer"];
const roleOpts = (cur: string) => ROLES.map((r) => h("option", { value: r, selected: r === cur }, roleName[r]));

export async function viewAdmin(tab = "people"): Promise<void> {
  if (me().role !== "officer") { location.hash = "#/home"; return; }
  const tabs: [string, string][] = [["people", "People"], ["villages", "Villages"], ["devices", "Devices"], ["messages", "Messages"], ["system", "System"]];
  const body = h("div", { id: "admin-body", class: "stack" }, h("p", { class: "muted" }, "Loading…"));
  shell("more",
    h("div", { class: "pagehead" }, h("a", { class: "small", href: "#/more" }, "← More"), h("h1", null, "Admin")),
    h("div", { class: "seg", role: "group", "aria-label": "Admin sections" }, tabs.map(([k, l]) => h("a", { class: "segl", href: `#/admin/${k}`, "aria-current": k === tab && "page" }, l))),
    body);
  try {
    if (tab === "villages") await adminVillages(body);
    else if (tab === "devices") await adminDevices(body);
    else if (tab === "messages") await adminMessages(body);
    else if (tab === "system") await adminSystem(body);
    else await adminPeople(body);
  } catch (e) {
    const err = asErr(e);
    fill(body, h("div", { class: "card" }, h("p", null, err.status === 404 ? "This needs the Python engine, which isn't running in this browser." : err.message)));
  }
}

async function adminPeople(body: HTMLElement): Promise<void> {
  const q = h("input", { type: "search", id: "pp-q", class: "grow", placeholder: "Search name or phone", "aria-label": "Search people" });
  const role = h("select", { id: "pp-role", class: "narrow", "aria-label": "Role" }, h("option", { value: "" }, "Everyone"), roleOpts(""));
  const list = h("section", { class: "card flush divide", id: "pp-list" });
  const temp = h("div", { id: "pp-temp" });
  fill(body, h("div", { class: "row" }, q, role), list, temp);
  const tag = (text: string) => h("span", { class: "tag" }, text);
  const load = async () => {
    const people = await api<AdminUser[]>("GET", `/api/users?q=${encodeURIComponent(q.value.trim())}&role=${role.value}`);
    fill(list, people.length ? people.map((p) => h("div", { class: "item", "data-uid": p.id },
      h("h3", { translate: "no" }, p.name), tag(roleName[p.role]),
      h("div", { class: "meta" },
        h("span", { class: "mono" }, p.phone), h("span", { translate: "no" }, p.village),
        !p.active && tag("Switched off"), !p.phone_verified && tag("Phone not verified"),
        p.failed_24h > 0 && tag(`${plural(p.failed_24h, "wrong PIN")} today`), p.last_seen ? h("span", null, `Last seen ${ago(p.last_seen)}`) : null),
      h("div", { class: "full row pp-actions" },
        h("select", { "data-role": true, "aria-label": "Role" }, roleOpts(p.role)), h("button", { type: "button", class: "btn small", "data-act": "role" }, "Save role"),
        h("button", { type: "button", class: "btn small", "data-act": "reset" }, p.secret === "password" ? "Reset password" : "Reset PIN"),
        p.failed_24h > 0 && h("button", { type: "button", class: "btn small", "data-act": "unlock" }, "Unlock"),
        h("button", { type: "button", class: `btn small ${p.active ? "danger" : ""}`, "data-act": "active", "data-on": p.active ? 0 : 1 }, p.active ? "Switch off" : "Switch on"))))
      : h("div", { class: "empty" }, h("b", null, "No one found")));
  };
  let t: ReturnType<typeof setTimeout> | undefined;
  q.oninput = () => { clearTimeout(t); t = setTimeout(() => load().catch((e) => toast(asErr(e).message)), 250); };
  role.onchange = () => load().catch((e) => toast(asErr(e).message));
  const showTemp = (name: string, t: TempSecret) => {
    if (!t.temp_pin && !t.temp_password) return;
    fill(temp, h("section", { class: "card warning", id: "pp-temp" },
      t.temp_password
        ? [h("span", { class: "label" }, "Temporary password for ", h("span", { translate: "no" }, name)),
          h("p", { class: "bigpin mono long", translate: "no" }, t.temp_password),
          h("p", { class: "small" }, "Tell them in person or by phone call. They sign in under 'Forest officer? Sign in with a password' and must then choose their own password. It isn't shown again.")]
        : [h("span", { class: "label" }, "Temporary PIN for ", h("span", { translate: "no" }, name)),
          h("p", { class: "bigpin mono" }, t.temp_pin),
          h("p", { class: "small" }, "Tell them in person or by phone call. They must choose a new PIN when they sign in. It isn't shown again.")]));
    temp.scrollIntoView({ behavior: "smooth", block: "center" });
  };
  list.onclick = async (e) => {
    const b = (e.target as Element).closest<HTMLElement>("[data-act]");
    if (!b) return;
    const row = b.closest("[data-uid]") as HTMLElement, uid = row.dataset.uid;
    try {
      if (b.dataset.act === "role") {
        const u = await api<AdminUser & TempSecret>("PATCH", `/api/users/${uid}`, { role: $<HTMLSelectElement>("[data-role]", row).value });
        toast("Role saved");
        showTemp(u.name, u);  // made an officer (or no longer one): a temporary password (or PIN) to hand over
      }
      if (b.dataset.act === "active") { await api("PATCH", `/api/users/${uid}`, { active: b.dataset.on === "1" }); toast(b.dataset.on === "1" ? "Account switched on" : "Account switched off"); }
      if (b.dataset.act === "unlock") { await api("POST", `/api/users/${uid}/unlock`); toast("Unlocked"); }
      if (b.dataset.act === "reset") {
        if (b.dataset.sure !== "1") { b.dataset.sure = "1"; b.textContent = "Tap again to reset"; return; }
        const r = await api<PinReset>("POST", `/api/users/${uid}/reset-pin`);
        showTemp(r.user.name, r);
      }
      await load();
    } catch (err) { toast(asErr(err).message); }
  };
  await load();
}

async function adminVillages(body: HTMLElement): Promise<void> {
  const vs = await api<AdminVillage[]>("GET", "/api/villages");
  const unverified = vs.filter((v) => v.active && !v.verified).length;
  const refreshMeta = async () => { state.meta = await api<Meta>("GET", "/api/meta"); };
  const text = (name: string, attrs: Record<string, string | number> = {}) => h("input", { name, type: "text", ...attrs });
  const coord = (name: string, label: string, attrs: Record<string, string | number>) => h("label", { class: "field", "data-field": name }, h("span", null, label), text(name, { inputmode: "decimal", ...attrs }));
  const check = (name: string, label: string, on: boolean) => h("label", { class: "switch" }, h("input", { type: "checkbox", name, checked: on }), h("span", null, label));
  const sourceField = (attrs: Record<string, string | number>) => h("label", { class: "field", "data-field": "source" }, h("span", null, "Where the position comes from"), text("source", { maxlength: 120, ...attrs }));
  const saveRow = (label: string, cls = "btn primary") => [h("div", { "data-errors": true }), h("div", null, h("button", { class: cls, type: "submit" }, label))];

  const csv = h("textarea", { id: "v-csv", class: "csv", placeholder: "name,lat,lng,source\nLotsu,26.2500,94.1000,Census 2011" });
  const result = h("p", { id: "v-result", class: "small" });
  const file = h("input", { type: "file", id: "v-file", accept: ".csv,text/csv,text/plain", "aria-label": "CSV file" });
  const add = h("form", { class: "card", id: "v-add", novalidate: true },
    h("h2", null, "Add a village"),
    h("label", { class: "field", "data-field": "name" }, h("span", null, "Name"), text("name", { maxlength: 60 })),
    h("div", { class: "grid2" }, coord("lat", "Latitude", { placeholder: "26.0972" }), coord("lng", "Longitude", { placeholder: "94.2582" })),
    sourceField({}),
    check("verified", "Position checked", false),
    saveRow("Add village"));
  const imp = h("form", { class: "card", id: "v-import", novalidate: true },
    h("h2", null, "Import a list"),
    h("p", { class: "small muted" }, "Paste CSV with a header row ", h("span", { class: "mono" }, "name,lat,lng,source"), ", or choose a file. Names already on the list get the new position; all imported positions count as checked."),
    file,
    h("label", { class: "field", "data-field": "csv" }, h("span", null, "CSV"), csv),
    saveRow("Import"),
    result);
  fill(body,
    unverified > 0 && h("div", { class: "notice" }, h("span", null, `${plural(unverified, "village position is", "village positions are")} not checked yet. Distances and alert areas depend on them.`)),
    h("section", { class: "card flush divide" }, vs.map((v) => {
      const f = h("form", { class: "stack vform", novalidate: true },
        h("div", { class: "grid2" }, coord("lat", "Latitude", { value: v.lat }), coord("lng", "Longitude", { value: v.lng })),
        sourceField({ value: v.source, placeholder: "e.g. Survey of India sheet 83G/1, GPS by guard" }),
        check("verified", "Position checked", v.verified),
        check("active", "Show in lists", !!v.active),
        saveRow("Save", "btn primary small"));
      f.onsubmit = async (e) => {
        e.preventDefault();
        const d = new FormData(f);
        try {
          await api("PATCH", `/api/villages/${v.id}`, { lat: d.get("lat"), lng: d.get("lng"), source: d.get("source"), verified: !!d.get("verified"), active: !!d.get("active") });
          await refreshMeta(); toast("Village saved"); adminVillages(body);
        } catch (err) { showErrors(f, asErr(err)); }
      };
      return h("div", { class: "item", "data-vid": v.id },
        h("h3", { translate: "no" }, v.name), v.verified ? h("span", { class: "tag me" }, "Checked") : h("span", { class: "tag" }, "Not checked"),
        h("div", { class: "meta" },
          h("span", { class: "mono" }, `${v.lat.toFixed(5)}, ${v.lng.toFixed(5)}`),
          h("span", { translate: "no" }, v.source || "—"),
          h("span", null, plural(v.people, "person", "people")),
          h("span", null, plural(v.incidents, "incident")),
          !v.active && h("span", { class: "tag" }, "Hidden")),
        h("details", { class: "full" }, h("summary", null, "Edit"), f));
    })),
    add,
    imp);
  add.onsubmit = async (e) => {
    e.preventDefault();
    const d = new FormData(add);
    try {
      await api("POST", "/api/villages", { name: d.get("name"), lat: d.get("lat"), lng: d.get("lng"), source: d.get("source"), verified: !!d.get("verified") });
      await refreshMeta(); toast("Village added"); adminVillages(body);
    } catch (err) { showErrors(add, asErr(err)); }
  };
  file.onchange = async () => { const fl = file.files && file.files[0]; if (fl) csv.value = await fl.text(); };
  imp.onsubmit = async (e) => {
    e.preventDefault();
    try {
      const r = await api<VillageImport>("POST", "/api/villages/import", { csv: csv.value });
      await refreshMeta();
      toast(`Imported: ${r.added} added, ${r.updated} updated`);
      await adminVillages(body);
      $("#v-result", body).textContent = r.skipped ? `Skipped ${plural(r.skipped, "line")} with a problem: ${r.skipped_lines.join(", ")}` : "";
    } catch (err) { showErrors(imp, asErr(err)); }
  };
}

/* Sirens, lights and speakers in villages. Each asks the server every
   poll_seconds with its own key and sounds while its village has an active
   elephant warning. A key is shown once, when it is made. */
const STALE_MS = 10 * 60_000;

async function adminDevices(body: HTMLElement, shown?: { name: string; token: string }): Promise<void> {
  const list = await api<DeviceList>("GET", "/api/devices");
  const tag = (text: string, cls = "") => h("span", { class: `tag ${cls}`.trim() }, text);
  const villageSelect = (cur: string) => h("select", { name: "village" }, state.meta.villages.map((v) => h("option", { value: v.name, selected: v.name === cur }, v.name)));
  const nameInput = (value = "") => h("input", { name: "name", type: "text", maxlength: 60, value, placeholder: "e.g. Siren at the church" });
  const seen = (d: Device) => {
    if (!d.last_seen_at) return tag("Never connected", "warn");
    const text = `Last seen ${ago(d.last_seen_at)}`;
    return d.active && Date.now() - d.last_seen_at > STALE_MS ? tag(text, "warn") : h("span", null, text);
  };
  const keyCard = shown && h("section", { class: "card warning", id: "dev-key", role: "status" },
    h("span", { class: "label" }, "Device key for ", h("span", { translate: "no" }, shown.name)),
    h("p", { class: "mono devkey", id: "dev-token", translate: "no" }, shown.token),
    h("div", null, h("button", { type: "button", class: "btn small", id: "dev-copy" }, icon("copy"), " Copy key")),
    h("p", { class: "small" }, "Put it into the device now. It isn't shown again: if it is lost, make a new key. Keep it private, like a PIN."));
  const add = h("form", { class: "card", id: "dev-add", novalidate: true },
    h("h2", null, "Add a device"),
    h("label", { class: "field", "data-field": "name" }, h("span", null, "Name"), nameInput()),
    h("label", { class: "field", "data-field": "village" }, h("span", null, "Village"), villageSelect(me().village)),
    h("div", { "data-errors": true }),
    h("div", null, h("button", { class: "btn primary", type: "submit" }, "Add device")));
  const items = list.devices.map((d) => {
    const f = h("form", { class: "stack", novalidate: true },
      h("label", { class: "field", "data-field": "name" }, h("span", null, "Name"), nameInput(d.name)),
      h("label", { class: "field", "data-field": "village" }, h("span", null, "Village"), villageSelect(d.village)),
      h("div", { "data-errors": true }),
      h("div", null, h("button", { class: "btn primary small", type: "submit" }, "Save")));
    f.onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(f);
      try { await api("PATCH", `/api/devices/${d.id}`, { name: fd.get("name"), village: fd.get("village") }); toast("Device saved"); await adminDevices(body); }
      catch (err) { showErrors(f, asErr(err)); }
    };
    return h("div", { class: "item", "data-did": d.id },
      h("h3", { translate: "no" }, d.name),
      d.alarm ? tag("Sounding now", "alarm") : tag(d.active ? "Quiet" : "Switched off"),
      h("div", { class: "meta" },
        h("span", { translate: "no" }, d.village),
        seen(d),
        d.firmware && h("span", { class: "mono", translate: "no" }, d.firmware),
        d.last_ip && h("span", { class: "mono", translate: "no" }, d.last_ip)),
      h("div", { class: "full row pp-actions" },
        h("button", { type: "button", class: "btn small", "data-act": "rotate" }, "New key"),
        h("button", { type: "button", class: `btn small ${d.active ? "danger" : ""}`, "data-act": "active", "data-on": d.active ? 0 : 1 }, d.active ? "Switch off" : "Switch on"),
        h("button", { type: "button", class: "btn small danger", "data-act": "delete" }, "Delete")),
      h("details", { class: "full" }, h("summary", null, "Edit"), f));
  });
  const url = location.origin + list.state_path;
  fill(body,
    keyCard,
    h("div", { class: "notice" }, h("span", null,
      `A siren or light in a village sounds while that village has an elephant warning (24 hours, or until an all-clear). Each device asks every ${list.poll_seconds} s.`)),
    h("section", { class: "card flush divide", id: "dev-list" }, items.length ? items
      : h("div", { class: "empty" }, h("b", null, "No devices yet"), h("span", null, "Add one below, then put its key into the device."))),
    add,
    h("section", { class: "card" },
      h("h2", null, "Setting up a device"),
      window.HATI_TRANSPORT
        ? h("p", { class: "small muted" }, "In this preview there is no server for devices to reach.")
        : h("p", { class: "small" }, "Devices ask ", h("span", { class: "mono", translate: "no" }, url), " with the header ", h("span", { class: "mono", translate: "no" }, "Authorization: Bearer <key>"), "."),
      h("p", { class: "small muted" }, "Wiring, safety and the ESP32 program are in devices/README.md in the HatiAlert source.")));
  if (keyCard) {
    $("#dev-copy", body).onclick = () => copy(shown!.token);
    keyCard.scrollIntoView({ behavior: "smooth", block: "center" });
  }
  add.onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(add);
    try {
      const r = await api<DeviceKey>("POST", "/api/devices", { name: fd.get("name"), village: fd.get("village") });
      toast("Device added"); await adminDevices(body, { name: r.device.name, token: r.token });
    } catch (err) { showErrors(add, asErr(err)); }
  };
  $("#dev-list", body).onclick = async (e) => {
    const b = (e.target as Element).closest<HTMLElement>("[data-act]");
    if (!b) return;
    const row = b.closest("[data-did]") as HTMLElement, did = row.dataset.did;
    const d = list.devices.find((x) => String(x.id) === did);
    if (!d) return;
    try {
      if (b.dataset.act === "active") { await api("PATCH", `/api/devices/${did}`, { active: b.dataset.on === "1" }); toast(b.dataset.on === "1" ? "Device switched on" : "Device switched off"); }
      if (b.dataset.act === "rotate" || b.dataset.act === "delete") {
        if (b.dataset.sure !== "1") { b.dataset.sure = "1"; b.textContent = b.dataset.act === "rotate" ? "Tap again: the old key stops working" : "Tap again to delete"; return; }
        if (b.dataset.act === "delete") { await api("DELETE", `/api/devices/${did}`); toast("Device deleted"); }
        else { const r = await api<DeviceKey>("POST", `/api/devices/${did}/rotate`); toast("New key made"); return await adminDevices(body, { name: r.device.name, token: r.token }); }
      }
      await adminDevices(body);
    } catch (err) { toast(asErr(err).message); }
  };
}

const MESSAGE_LABEL: Record<MessageStatus, string> = { queued: "Waiting", sent: "Sent", failed: "Failed", manual: "To send by hand" };
const statusLabel = (k: string) => MESSAGE_LABEL[k as MessageStatus] || k;

async function adminMessages(body: HTMLElement): Promise<void> {
  const box = await api<Outbox>("GET", "/api/outbox");
  fill(body,
    h("div", { class: "notice" }, h("span", null, box.mode === "manual" ? "Text messages aren't connected to an SMS service yet. Send these from a phone, then mark them sent." : "Alerts are texted automatically. Failed ones can be tried again.")),
    box.batches.length ? box.batches.map((b) => h("section", { class: "card", "data-batch": b.alert_id },
      h("div", { class: "row between" },
        h("h3", null, `${b.level_label} · `, h("span", { translate: "no" }, b.villages.join(", "))),
        h("span", { class: "small muted" }, ago(b.sent_at))),
      h("p", { class: "mono small msgtext", translate: "no" }, b.text),
      h("div", { class: "chips" }, Object.entries(b.counts).map(([k, n]) => h("span", { class: "tag" }, `${statusLabel(k)}: ${n}`))),
      h("div", { class: "row" },
        h("button", { type: "button", class: "btn small", "data-copy-text": true }, icon("copy"), " Copy message"),
        h("button", { type: "button", class: "btn small", "data-copy-nums": true }, icon("copy"), " Copy numbers"),
        b.counts.manual ? h("button", { type: "button", class: "btn small primary", "data-mark": "sent" }, "Mark all sent") : null,
        b.counts.failed && box.mode !== "manual" ? h("button", { type: "button", class: "btn small", "data-mark": "queued" }, "Try failed again") : null),
      h("details", null,
        h("summary", null, plural(b.recipients.length, "person", "people")),
        h("ul", { class: "plain stack small" }, b.recipients.map((r) => h("li", { class: "row between" },
          h("span", { translate: "no" }, `${r.name || "—"} · ${r.village || ""}`),
          h("span", { class: "mono" }, r.phone),
          h("span", { class: "tag" }, statusLabel(r.status)))))))) : h("div", { class: "empty" }, h("b", null, "No alert messages yet"), h("span", null, "Each alert lists the people in those villages here.")),
    box.replies.length > 0 && h("section", { class: "card", id: "replies" },
      h("h2", null, "Replies to text-message reports"),
      h("ul", { class: "plain stack" }, box.replies.map((r) => h("li", { class: "stack", "data-reply": r.id },
        h("div", { class: "row between" },
          h("span", null, h("span", { class: "mono" }, r.phone), r.name ? [" · ", h("span", { translate: "no" }, r.name)] : null),
          h("span", { class: "small muted" }, ago(r.created_at)),
          h("span", { class: "tag" }, statusLabel(r.status))),
        h("p", { class: "mono small msgtext", translate: "no" }, r.text),
        h("div", { class: "row" },
          h("button", { type: "button", class: "btn small", "data-copy-reply": true }, icon("copy"), " Copy message"),
          h("button", { type: "button", class: "btn small", "data-copy-phone": true }, icon("copy"), " Copy number"),
          r.status === "manual" ? h("button", { type: "button", class: "btn small primary", "data-mark-reply": "sent" }, "Mark sent") : null,
          r.status === "failed" && box.mode !== "manual" ? h("button", { type: "button", class: "btn small", "data-mark-reply": "queued" }, "Try again") : null))))));
  body.onclick = async (e) => {
    const t = e.target as Element;
    const li = t.closest<HTMLElement>("[data-reply]");
    if (li) {
      const r = box.replies.find((x) => String(x.id) === li.dataset.reply);
      if (!r) return;
      if (t.closest("[data-copy-reply]")) copy(r.text);
      if (t.closest("[data-copy-phone]")) copy("+91" + r.phone);
      const m = t.closest<HTMLElement>("[data-mark-reply]");
      if (m) {
        try { await api("POST", "/api/outbox/mark", { ids: [r.id], status: m.dataset.markReply }); toast(m.dataset.markReply === "sent" ? "Marked sent" : "Trying again"); adminMessages(body); }
        catch (err) { toast(asErr(err).message); }
      }
      return;
    }
    const card = t.closest<HTMLElement>("[data-batch]");
    if (!card) return;
    const b = box.batches.find((x) => String(x.alert_id) === card.dataset.batch);
    if (!b) return;
    if (t.closest("[data-copy-text]")) copy(b.text);
    if (t.closest("[data-copy-nums]")) copy(b.recipients.map((r) => "+91" + r.phone).join(", "));
    const m = t.closest<HTMLElement>("[data-mark]");
    if (m) {
      const want = m.dataset.mark, from = want === "sent" ? "manual" : "failed";
      try { await api("POST", "/api/outbox/mark", { ids: b.recipients.filter((r) => r.status === from).map((r) => r.id), status: want }); toast(want === "sent" ? "Marked sent" : "Trying again"); adminMessages(body); }
      catch (err) { toast(asErr(err).message); }
    }
  };
}

async function adminSystem(body: HTMLElement): Promise<void> {
  const st = await api<AdminStatus>("GET", "/api/admin/status");
  const mb = (n: number) => (n / 1e6).toFixed(1) + " MB";
  const bk = st.system && st.system.backups;
  const mono = (text: string) => h("span", { class: "mono" }, text);
  const tags = Object.entries(st.outbox).map(([k, n]) => h("span", { class: "tag" }, `${k}: ${n}`));
  const inb = st.sms_inbound;
  fill(body,
    h("section", { class: "card" },
      h("h2", null, "Text messages"),
      h("p", null, st.sms.enabled ? `Connected (${st.sms.mode}${st.sms.host ? `, ${st.sms.host}` : ""}).` : "Not connected. Alerts are listed under Messages for staff to send by hand, and sign-up codes are off."),
      h("div", { class: "chips" }, tags.length ? tags : h("span", { class: "small muted" }, "No messages yet."))),
    h("section", { class: "card", id: "sys-inbound" },
      h("h2", null, "Reports by text message"),
      inb.enabled
        ? [
          h("p", null, "On. Give your SMS provider this address for received messages:"),
          h("p", { class: "mono msgtext", translate: "no" }, location.origin + inb.path),
          h("p", { class: "small" }, "The provider sends the secret in the ", mono(inb.header), " header, or adds ", mono("?secret=…"), " to the address if it can't set headers. Sender field: ", mono(inb.from_field), ", text field: ", mono(inb.text_field), "."),
          h("p", { class: "small muted" }, `${plural(inb.received_24h, "text")} received in the last 24 hours`, inb.last_at ? ` · last ${ago(inb.last_at)}` : "", "."),
        ]
        : [
          h("p", null, "Off. People without a smartphone can't report by SMS yet."),
          h("p", { class: "small muted" }, "Set ", mono("HATIALERT_SMS_INBOUND_SECRET"), " on the server and give the provider the webhook address (deploy/README.md, section 6)."),
        ]),
    h("section", { class: "card" },
      h("h2", null, "Backups"),
      bk && bk.dir
        ? [
          h("p", null, `Every ${bk.every_hours} h to `, mono(bk.dir), `, keeping ${bk.keep}.`),
          h("p", { class: "small muted" },
            bk.last_at ? [`Last backup ${ago(bk.last_at)}: `, mono(bk.last_path || "")] : "First backup is running.",
            bk.error ? ` · Last error: ${bk.error}` : ""),
        ]
        : [
          h("p", null, "Automatic backups are off."),
          h("p", { class: "small muted" }, "Start the server with ", mono("--backup-dir /path/to/backups"), ", or run ", mono("python -m hatialert backup"), " on a schedule.", window.HATI_TRANSPORT ? " In this preview, data stays in this browser only." : ""),
        ]),
    h("section", { class: "card" },
      h("h2", null, "Storage"),
      h("dl", { class: "facts" },
        h("div", null, h("dt", null, "Database"), h("dd", null, mb(st.storage.db_bytes))),
        h("div", null, h("dt", null, "Photos and voice"), h("dd", null, mb(st.storage.media_bytes))),
        h("div", null, h("dt", null, "People"), h("dd", null, st.storage.users)),
        h("div", null, h("dt", null, "Incidents"), h("dd", null, st.storage.incidents)))),
    h("section", { class: "card" },
      h("h2", null, "Recent admin actions"),
      st.audit.length
        ? h("ul", { class: "plain stack small" }, st.audit.map((a) => h("li", null,
          h("b", null, a.action.replace(/_/g, " ")), " ",
          h("span", { class: "muted" }, ago(a.at), a.by ? ` · ${a.by}` : ""),
          h("br"),
          h("span", { translate: "no" }, a.detail))))
        : h("p", { class: "small muted" }, "Nothing yet.")));
}

