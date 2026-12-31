const $ = (selector) => document.querySelector(selector);
const icons = {
  explore: "M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z",
  compare: "M3 7h17l-4-4M21 17H4l4 4M20 7l-4 4M4 17l4-4",
  history: "M3 11a9 9 0 1 1 2 7M3 4v7h7M12 7v5l3 2",
  refresh: "M3 10a9 9 0 0 1 15-5l3 4M21 3v6h-6M21 14a9 9 0 0 1-15 5l-3-4M3 21v-6h6",
  table: "M3 5q0-2 2-2h14q2 0 2 2v14q0 2-2 2H5q-2 0-2-2ZM3 9h18M3 15h18M10 9v12",
  schema: "M3 3h7v7H3zM14 14h7v7h-7zM10 6h7v8M7 10v7h7",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0M15 15l6 6",
  down: "m6 9 6 6 6-6",
  plus: "M5 12h14M12 5v14",
  minus: "M5 12h14",
  fit: "M3 9V3h6M15 3h6v6M21 15v6h-6M9 21H3v-6",
  key: "M14 13a5.5 5.5 0 1 0-3-3L3 18v3h4v-3h3v-2Z",
  link:
    "M10 14a4 4 0 0 1 0-6l4-4a4.25 4.25 0 1 1 6 6l-2 2M14 10a4 4 0 0 1 0 6l-4 4a4.25 4.25 0 1 1-6-6l2-2",
  number: "M10 3 6 21M18 3l-4 18M4 9h17M3 15h17",
  string: "M5 7V4h14v3M12 4v16M8 20h8",
  boolean: "M4 12l6 6L20 6",
  close: "M6 6l12 12M6 18 18 6",
  check: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M8 12l3 3 5-6",
  branch:
    "M6 3v12M6 15q12 0 12-6M9 18a3 3 0 1 1-6 0 3 3 0 1 1 6 0M21 6a3 3 0 1 1-6 0 3 3 0 1 1 6 0",
  upload: "M12 16V3m-6 6 6-6 6 6M4 15v5h16v-5",
};
const icon = (name, size = 17) =>
  `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${
    icons[name]
  }"/></svg>`;
const esc = (v) =>
  String(v).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll(
    '"',
    "&quot;",
  );
const pages = { explore: "Explorateur", compare: "Comparaison", history: "Historique" };
const colors = ["#2474db", "#079875", "#da7a20", "#7952df", "#d74d86", "#118da1", "#63728b"];
const color = (m) => colors[models.indexOf(m) % colors.length];
const main = $("main"), dialog = $("dialog");
let page = "explore",
  env = "staging",
  tab = "schema",
  models = [],
  counts,
  selected,
  offset = 0,
  rows = [],
  comparison,
  plan,
  busy = false;
const instance = () => env === "staging" ? "Staging" : "Production";
const environment = () =>
  `<div class="environment"><i class="dot ${env}"></i><select aria-label="Environnement" id="env"><option value="staging">Staging</option><option value="production" ${
    env === "production" ? "selected" : ""
  }>Production</option></select>${icon("down")}</div>`;
const empty = (text) => `<div class="empty">${icon("table", 30)}<p>${text}</p></div>`;
const closeButton = `<button data-act="close" aria-label="Fermer">${icon("close")}</button>`;
async function api(action, values = {}) {
  const response = await fetch("/api", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, env, ...values }),
  });
  const body = await response.json();
  if (!response.ok) throw Error(body.error || "Connexion impossible");
  return body;
}
function modal(html) {
  dialog.innerHTML = html;
  dialog.showModal();
}
async function run(work) {
  if (busy) return;
  busy = true;
  main.inert = true;
  $("#connection").textContent = "En cours…";
  try {
    await work();
    $("#connection").innerHTML = '<i class="dot"></i>Connecté';
  } catch (e) {
    $("#connection").textContent = "Erreur";
    const error = `<div class="pad error"><strong>Opération interrompue</strong><p>${
      esc(e.message)
    }</p><button data-act="refresh">Actualiser</button></div>`;
    if (dialog.open) dialog.innerHTML = error + closeButton;
    else main.innerHTML = error;
  } finally {
    main.inert = false;
    busy = false;
  }
}
async function render() {
  dialog.close();
  plan = null;
  $("nav").innerHTML = Object.entries(pages).map(([id, title]) =>
    `<button class="${id === page ? "active" : ""}" data-act="${id}">${icon(id)}${title}</button>`
  ).join("");
  if (page === "compare") return compare();
  if (page === "history") return historyPage();
  const data = await api("explore");
  models = data.models;
  counts = new Map(data.counts.map((c) => [c.name, c.total]));
  if (!models.some((m) => m.name === selected)) selected = models[0]?.name;
  main.innerHTML = `<aside>${environment()}<div class="caption">MODÈLES · ${models.length}</div>
 <label class="search">${
    icon("search")
  }<input type="search" placeholder="Rechercher un modèle" aria-label="Rechercher un modèle"></label>
 <div class="list">${
    models.map((m) =>
      `<button data-act="select" data-name="${m.name}" title="${m.name}"><b style="color:${
        color(m)
      }">${icon("table")}</b><span>${m.name}</span><small>${
        counts.get(m.name) ?? 0
      }</small></button>`
    ).join("")
  }</div>
 <footer>${icon("branch")}Révision ${data.revision}<button data-act="history" title="Historique">${
    icon("history")
  }</button></footer></aside>
 <section><div class="tools"><div class="tabs"><button data-act="schema">${
    icon("schema")
  }Schéma</button><button data-act="data">${icon("table")}Données</button></div>
 <button class="primary" data-act="compare">${
    icon("compare")
  }Comparer</button></div><div id="view"></div></section>`;
  $(".search input").oninput = (e) => {
    for (const button of document.querySelectorAll(".list button")) {
      button.hidden = !button.dataset.name.toLowerCase().includes(e.target.value.toLowerCase());
    }
  };
  await view();
}
async function view() {
  for (const button of document.querySelectorAll(".tabs button")) {
    button.classList.toggle("active", button.dataset.act === tab);
  }
  for (const button of document.querySelectorAll(".list button")) {
    button.classList.toggle("active", tab === "data" && button.dataset.name === selected);
  }
  const area = $("#view");
  area.className = tab === "schema" ? "canvas" : "panel";
  if (!models.length) {
    area.innerHTML = empty("Aucun modèle sur cette instance.");
    return;
  }
  if (tab === "schema") graph(area);
  else await dataPage(area);
}
const type = (f) => typeof f === "string" ? f : f.references || f.type;
const entries = (m) => [["id", "string"], ...Object.entries(m.fields)];
function graph(area) {
  const visible = (m) => entries(m).filter(([, field], i) => i < 6 || field.references);
  const edges = models.flatMap((m) =>
    visible(m).flatMap(([, field], i) =>
      field.references ? [{ from: m.name, to: field.references, i }] : []
    )
  );
  const degree = (m) => edges.filter((e) => e.from === m.name || e.to === m.name).length;
  const ordered = [...models].sort((a, b) => degree(b) - degree(a));
  const root = ordered[0];
  const adjacent = (a, b) =>
    edges.some((e) => e.from === a.name && e.to === b.name || e.to === a.name && e.from === b.name);
  const rest = ordered.slice(1).sort((a, b) =>
    Number(adjacent(root, b)) - Number(adjacent(root, a))
  );
  const cols = Math.min(3, models.length);
  const heights = Array(cols).fill(0);
  const points = new Map();
  const gap = 30, step = 338, card = 262;
  // Keep the hub between its neighbours, then put leaves near their parent.
  for (const [index, m] of [root, ...rest].entries()) {
    const scores = heights.map((height, col) => {
      let score = height;
      for (const other of models) {
        const point = points.get(other.name);
        if (point && adjacent(other, m)) {
          const distance = Math.abs(point.col - col);
          if (distance > 1) score += 500;
          if (other === root && distance === 0) score += 240;
          if (other !== root && distance === 0) score -= 220;
        }
      }
      return score;
    });
    const col = cols === 3 && index < 3 ? [1, 2, 0][index] : scores.indexOf(Math.min(...scores));
    const h = 64 + visible(m).length * 28 + (entries(m).length > visible(m).length ? 28 : 0);
    points.set(m.name, { col, x: col * step, y: heights[col] });
    heights[col] += h + gap;
  }
  const width = (cols - 1) * step + card, height = Math.max(...heights) - gap;
  for (const p of points.values()) p.y += (height - heights[p.col] + gap) / 2;
  const paths = edges.map(({ from, to, i }) => {
    const a = points.get(from), b = points.get(to);
    const direction = a.x <= b.x ? 1 : -1;
    const x = a.x + (direction === 1 ? card : 0), y = a.y + 68 + i * 28;
    const u = b.x + (direction === -1 || a.x === b.x ? card : 0), v = b.y + 68;
    const bend = a.x === b.x ? x + 44 : (x + u) / 2;
    return `<path d="M${x} ${y} C${bend} ${y} ${bend} ${v} ${u} ${v}" stroke="#949fbc" stroke-width="1.8" fill="none"/><circle cx="${x}" cy="${y}" r="4" fill="#8061e8"/><circle cx="${u}" cy="${v}" r="3.5" stroke="#8061e8" stroke-width="2" fill="white"/>`;
  }).join("");
  area.innerHTML = `<div class="world"><svg class="edges" width="1" height="1">${paths}</svg>
 ${
    models.map((m) => {
      const { x, y } = points.get(m.name);
      return `<div role="button" tabindex="0" data-act="detail" data-name="${m.name}" class="node" style="--tone:${
        color(m)
      };left:${x}px;top:${y}px">
 <div class="nodehead">${icon("table", 19)}<span>${m.name}</span><small>${
        counts.get(m.name)
      }</small></div>
 ${
        visible(m).map(([k, f]) => {
          const kind = k === "id"
            ? "key"
            : f.references
            ? "link"
            : type(f).replace("?", "").replace("integer", "number");
          return `<div class="field ${kind}">${icon(kind, 15)}<span>${k}</span><code>${
            type(f)
          }</code></div>`;
        }).join("")
      }${
        entries(m).length > visible(m).length
          ? `<div class="field muted">+ ${entries(m).length - visible(m).length} champs</div>`
          : ""
      }</div>`;
    }).join("")
  }</div>
 <div class="legend">${models.length} modèle${
    models.length === 1 ? "" : "s"
  } &nbsp;·&nbsp; ${edges.length} relation${edges.length === 1 ? "" : "s"}</div>
 <div class="zoom"><button title="Réduire" data-act="minus">${
    icon("minus")
  }</button><span></span><button title="Agrandir" data-act="plus">${
    icon("plus")
  }</button><button title="Tout afficher" data-act="fit">${icon("fit")}</button></div>`;
  let x, y, scale, drag;
  function draw() {
    $(".world").style.transform = `translate(${x}px,${y}px) scale(${scale})`;
    $(".zoom span").textContent = Math.round(scale * 100) + " %";
  }
  function fit() {
    scale = Math.max(
      .15,
      Math.min(1.2, (area.clientWidth - 70) / width, (area.clientHeight - 76) / height),
    );
    x = (area.clientWidth - width * scale) / 2;
    y = (area.clientHeight - height * scale - 36) / 2;
    draw();
  }
  function zoom(factor, cx = area.clientWidth / 2, cy = area.clientHeight / 2) {
    const next = Math.max(.15, Math.min(2, scale * factor));
    x = cx - (cx - x) * next / scale;
    y = cy - (cy - y) * next / scale;
    scale = next;
    draw();
  }
  $(".zoom").onclick = (e) => {
    const action = e.target.closest("button")?.dataset.act;
    if (action === "fit") fit();
    else if (action) zoom(action === "plus" ? 1.2 : 1 / 1.2);
  };
  area.onwheel = (e) => {
    e.preventDefault();
    const box = area.getBoundingClientRect();
    zoom(Math.exp(-e.deltaY * .002), e.clientX - box.left, e.clientY - box.top);
  };
  area.onpointerdown = (e) => {
    if (e.target.closest("[data-act]")) return;
    drag = [e.clientX - x, e.clientY - y];
    area.setPointerCapture(e.pointerId);
  };
  area.onpointermove = (e) => {
    if (drag) {
      x = e.clientX - drag[0];
      y = e.clientY - drag[1];
      draw();
    }
  };
  area.onlostpointercapture = () => drag = null;
  area.onkeydown = (e) => {
    if (e.key === "Enter" || e.key === " ") e.target.click();
  };
  fit();
  globalThis.onresize = () => {
    if (area.isConnected && tab === "schema") fit();
  };
}
function detail(name) {
  const model = models.find((m) => m.name === name);
  const inverse = models.flatMap((m) =>
    entries(m).filter(([, f]) => f.references === name).map(([field, f]) =>
      `<button class="soft" data-act="detail" data-name="${m.name}">${f.inverse} → ${m.name}.${field}</button>`
    )
  );
  modal(
    `<div class="row between"><h2>${name}</h2>${closeButton}</div><p class="muted">${instance()} · ${
      counts.get(name)
    } enregistrements</p>
 <table><thead><tr><th>Champ</th><th>Type</th><th>Contraintes</th></tr></thead><tbody>
 ${
      entries(model).map(([k, f]) => {
        const attributes = [
          k === "id"
            ? "Clé primaire"
            : f.optional || type(f).endsWith("?")
            ? "Facultatif"
            : "Requis",
        ];
        for (const [key, label] of [["min", "Min."], ["max", "Max."], ["$default", "Défaut"]]) {
          if (f[key] !== undefined) attributes.push(label + " " + esc(f[key]));
        }
        return `<tr><td>${k}</td><td>${
          f.references
            ? `<button class="soft" data-act="detail" data-name="${f.references}">${f.references}</button>`
            : type(f)
        }</td><td>${attributes.join(" · ")}</td></tr>`;
      }).join("")
    }</tbody></table>
 ${inverse.length ? `<p>Relations inverses</p><div class="row">${inverse.join("")}</div>` : ""}
 <p><button class="primary" data-act="select" data-name="${name}">Voir les données</button></p>`,
  );
}
const value = (v) => v == null ? "—" : esc(v);
async function dataPage(area) {
  area.onwheel =
    area.onpointerdown =
    area.onpointermove =
    area.onkeydown =
      null;
  const result = await api("rows", { name: selected, offset });
  rows = result.rows;
  const fields = Object.keys(models.find((m) => m.name === selected).fields).concat("id");
  const display = (v) =>
    typeof v === "string" && /^[a-f0-9]{8}-[a-f0-9-]{27}$/.test(v)
      ? `<code title="${v}">${v.slice(0, 8)}…</code>`
      : value(v);
  area.innerHTML =
    `<div class="row between"><h1>${selected}</h1><span class="badge">${result.total} enregistrement${
      result.total === 1 ? "" : "s"
    }</span></div>
 ${
      rows.length
        ? `<div class="box"><table><thead><tr>${
          fields.map((f) => `<th>${f}</th>`).join("")
        }</tr></thead><tbody>${
          rows.map((r, i) =>
            `<tr data-act="record" data-name="${i}">${
              fields.map((f) =>
                `<td><button data-act="record" data-name="${i}">${display(r[f])}</button></td>`
              ).join("")
            }</tr>`
          ).join("")
        }</tbody></table></div>`
        : empty("Aucune donnée à afficher.")
    }
 <footer>Page ${offset / 25 + 1} sur ${
      Math.max(1, Math.ceil(result.total / 25))
    }<button data-act="prev" ${
      !offset ? "disabled" : ""
    }>Précédente</button><button data-act="next" ${
      offset + 25 >= result.total ? "disabled" : ""
    }>Suivante</button></footer>`;
}
const groups = {
  models: "Modèles",
  actions: "Actions",
  bindings: "Bindings",
  events: "Événements",
  services: "Services",
  migrations: "Migrations",
};
function definition(env, group, name) {
  const item = comparison[env].config[group].find((i) => i.name === name);
  if (!item) return '<div class="muted">Absent</div>';
  const { code, ...json } = item;
  return `<pre>${esc(JSON.stringify(json, null, 2))}</pre>${code ? `<pre>${esc(code)}</pre>` : ""}`;
}
async function compare() {
  comparison = await api("compare");
  const { staging, production, changes } = comparison;
  const labels = { added: "Ajout", changed: "Modification", removed: "Suppression" };
  const changesList = Object.entries(changes).flatMap(([group, items]) =>
    Object.entries(items).flatMap(([kind, names]) =>
      names.map((name) =>
        `<details><summary><span class="badge ${kind}">${labels[kind]}</span> &nbsp;${
          groups[group]
        } / <strong>${esc(name)}</strong></summary>
 <div class="split pad">${
          ["production", "staging"].map((e) =>
            `<div><b>${e === "production" ? "Production actuelle" : "Staging proposé"}</b>${
              definition(e, group, name)
            }</div>`
          ).join("")
        }</div></details>`
      )
    )
  );
  main.innerHTML =
    `<div class="panel"><div class="inner"><div class="row between"><h1>Comparaison</h1>
 <button class="primary" data-act="validate" ${changesList.length ? "" : "disabled"}>${
      icon("check")
    }Valider les changements</button></div>
 <p class="muted">La publication remplace la configuration de production. Les données métier restent sur leur instance.</p>
 <div class="split">${
      [staging, production].map((s) =>
        `<div class="box pad"><div class="row"><i class="dot ${s.environment}"></i><h2>${
          s === staging ? "Staging" : "Production"
        }</h2><span class="badge">Révision ${s.revision}</span></div>
 <p class="muted">${
          Object.entries(groups).map(([k, v]) =>
            s.config[k].length + " " + (s.config[k].length === 1 ? v.slice(0, -1) : v).toLowerCase()
          ).join(
            " · ",
          )
        }</p></div>`
      ).join("")
    }</div>
 ${
      changesList.length
        ? `<p>${changesList.length} changement${changesList.length > 1 ? "s" : ""} à publier</p>${
          changesList.join("")
        }`
        : `<div class="box empty">${
          icon("check", 36)
        }<h2>Configurations identiques</h2><p>Aucun changement à publier du staging vers la production.</p></div>`
    }
 </div></div>`;
}
const revisions = () => ({
  source: comparison.staging.revision,
  target: comparison.production.revision,
});
async function validate() {
  const result = await api("validate", revisions());
  if (result.revision !== revisions().target) {
    throw Error("Production modifiée. Actualisez la comparaison.");
  }
  plan = result.plan;
  modal(`<div class="row between"><h2>Publier en production ?</h2>${closeButton}</div>
 <p class="ok pad">Validation réussie sur la production · révision ${result.revision}</p>
 <p>La révision ${revisions().source} du staging remplacera la configuration de production. Les modèles retirés seront archivés.</p>
 ${
    result.migrations.length
      ? `<strong>Migrations à appliquer</strong>${
        result.migrations.map((m) =>
          `<p>${esc(m.name)} · ${esc(m.model)} · ${m.records} lignes</p>`
        ).join("")
      }`
      : "<p>Aucune migration à appliquer.</p>"
  }
 <label>Message de publication<input id="message" maxlength="250" value="Publication du staging · révision ${revisions().source}"></label>
 <div class="row between"><button data-act="close">Annuler</button><button class="primary" data-act="apply">${
    icon("upload")
  }Publier en production</button></div>`);
}
async function publish() {
  const message = $("#message").value.trim();
  if (!message) {
    $("#message").focus();
    return;
  }
  dialog.querySelectorAll("button,input").forEach((el) => el.disabled = true);
  const result = await api("apply", { ...revisions(), plan, message });
  $("#notice").textContent = "Publication réussie · Production révision " + result.revision;
  setTimeout(() => $("#notice").textContent = "", 6000);
  await render();
}
async function historyPage() {
  const list = await api("history");
  main.innerHTML =
    `<div class="panel"><div class="inner"><div class="row between"><h1>Historique</h1><div style="width:185px">${environment()}</div></div><div class="box"><table><thead><tr><th>Révision</th><th>Date</th><th>Message</th></tr></thead><tbody>
 ${
      list.map((r, i) =>
        `<tr><td><span class="badge">${r.revision}</span> ${i === 0 ? "Active" : ""}</td><td>${
          new Date(r.createdAt).toLocaleString("fr-FR")
        }</td><td title="${esc(r.message)}">${esc(r.message)}</td></tr>`
      ).join("")
    }</tbody></table></div></div></div>`;
}
document.onchange = (e) => {
  if (e.target.id === "env") {
    run(() => {
      env = e.target.value;
      offset = 0;
      return render();
    });
  }
};
document.onclick = (e) => {
  const el = e.target.closest("[data-act]");
  if (!el) return;
  const { act, name } = el.dataset;
  if (["fit", "plus", "minus"].includes(act)) return;
  run(() => {
    if (act === "close") return dialog.close();
    if (act === "detail") return detail(name);
    if (act === "record") {
      return modal(
        `<div class="row between"><h2>${selected}</h2>${closeButton}</div><pre>${
          esc(JSON.stringify(rows[name], null, 2))
        }</pre>`,
      );
    }
    if (act === "validate") return validate();
    if (act === "apply") return publish();
    if (["select", "data", "schema", "prev", "next"].includes(act)) {
      dialog.close();
      if (act === "select") selected = name;
      tab = act === "schema" ? "schema" : "data";
      offset = act === "prev" ? offset - 25 : act === "next" ? offset + 25 : 0;
      return view();
    }
    if (Object.hasOwn(pages, act)) page = act;
    return render();
  });
};
$('[data-act="refresh"]').innerHTML = icon("refresh", 18);
run(render);
