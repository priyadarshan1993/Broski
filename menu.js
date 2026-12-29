(() => {
  "use strict";
  const config = window.MENU_CONFIG || {};
  const $ = id => document.getElementById(id);
  const nav = $("nav"), menu = $("menu"), search = $("search");
  const clear = $("clear-search"), result = $("result-status"), status = $("connection-status");
  const sticky = document.querySelector(".sticky"), dietPanel = $("diet-panel");
  const panel = $("search-panel"), toggle = $("search-toggle");
  const types = ["food", "liquor"];
  const label = kind => kind === "food" ? "Food" : "Drinks";
  const pageKey = "daily-menu-view-v21-final:" + location.pathname;
  // UI state only. Menu data is never loaded from or saved to browser storage.
  const initialView = (() => {
    try {
      const view = JSON.parse(sessionStorage.getItem(pageKey));
      sessionStorage.removeItem(pageKey);
      return view && Date.now() - view.savedAt < 120000 ? view : null;
    } catch { return null; }
  })();
  const urlTab = new URL(location.href).searchParams.get("menu");
  let tab = types.includes(urlTab) ? urlTab : document.body.dataset.menu === "liquor" ? "liquor" : "food";
  if (types.includes(initialView?.tab)) tab = initialView.tab;
  const filters = ["all", "veg", "nonveg", "spicy"];
  let diet = filters.includes(initialView?.diet) && tab === "food" ? initialView.diet : "all";
  search.value = String(initialView?.query || "");
  let searchOpen = Boolean(initialView?.open || search.value);
  let restoreView = Boolean(initialView);
  let activeId = "", scrollFrame = 0;
  const opened = new Set(Array.isArray(initialView?.expanded) ? initialView.expanded : []);
  const states = Object.fromEntries(types.map(kind => [kind, {
    source: String(config[kind + "CsvUrl"] || "").trim(),
    groups: [], signature: "", issues: [], phase: "loading", busy: false
  }]));
  for (const kind of types) if (!states[kind].source) states[kind].phase = "unconfigured";
  const interval = Math.max(5000, Number(config.refreshIntervalMs) || 30000);
  // RFC-style CSV, including BOM, escaped quotes, embedded commas and line breaks.
  function parseCSV(input) {
    const text = input.replace(/^\uFEFF/, "");
    const output = [];
    let row = [], field = "", quoted = false, closed = false;
    const endField = () => { row.push(field); field = ""; closed = false; };
    const endRow = () => { endField(); output.push(row); row = []; };
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
        else if (c === '"') { quoted = false; closed = true; }
        else field += c;
        continue;
      }
      if (c === ",") endField();
      else if (c === "\n" || c === "\r") {
        if (c === "\r" && text[i+1] === "\n") i++;
        endRow();
      } else if (c === '"' && field === "" && !closed) quoted = true;
      else if (closed || c === '"') throw new Error("Invalid CSV quoting");
      else field += c;
    }
    if (quoted) throw new Error("Unclosed CSV quote");
    if (row.length || field || closed) endRow();
    return output;
  }
  const fold = s => String(s ?? "").normalize("NFKC").toLocaleLowerCase("en-IN").trim();
  function availableValue(value) {
    const v = fold(value);
    if (!v || ["yes","true","1","available","in stock"].includes(v)) return true;
    if (["no","false","0","sold out","sold-out","unavailable","out of stock"].includes(v)) return false;
    throw new Error("Available must be YES or NO");
  }
  function dietValue(value) {
    const v = fold(value).replace(/[\s_-]+/g,"");
    if (!v) return "";
    if (["veg","vegetarian"].includes(v)) return "veg";
    if (["nonveg","nonvegetarian"].includes(v)) return "nonveg";
    throw new Error("Type must be VEG or NON-VEG (or blank)");
  }
  function spicyValue(value) {
    const v = fold(value);
    if (!v) return null;
    if (["yes", "true", "1"].includes(v)) return true;
    if (["no", "false", "0"].includes(v)) return false;
    throw new Error("Spicy must be YES or NO (or blank)");
  }
  function parsePrice(value) {
    const text = String(value ?? "").trim().replace(/^₹\s*/, "");
    // Allow plain numeric, correctly grouped Western/Indian amounts, and decimals.
    // Malformed commas, blank prices, and negative/non-numeric values are invalid.
    if (!/^(?:\d+(?:\.\d+)?|\.\d+|(?:\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})*,\d{3})(?:\.\d+)?)$/.test(text)) return null;
    const price = Number(text.replace(/,/g,""));
    return Number.isFinite(price) && price <= Number.MAX_SAFE_INTEGER ? price : null;
  }
  function validate(raw, kind) {
    if (!Array.isArray(raw) || raw.length > 20000) throw new Error("Invalid menu response");
    const nonempty = raw.map((cells, i) => ({cells, row:i+1}))
      .filter(({cells}) => Array.isArray(cells) && cells.some(c => String(c ?? "").trim()));
    if (!nonempty.length) throw new Error("Menu header missing");
    const header = nonempty.shift().cells.map(fold);
    if (header[0] !== "itemname" || header[1] !== "price" || header[2] !== "description")
      throw new Error("Expected ItemName, Price, Description columns");
    const extra = header.slice(3).filter(Boolean);
    if (extra.some(h => !["available","type","spicy","tag"].includes(h)) || new Set(extra).size !== extra.length)
      throw new Error("Optional columns must be Available, Type, Spicy, Tag (no duplicates)");
    const col = name => header.indexOf(name);
    const rows = [], issues = [];
    for (const {cells:r, row} of nonempty) {
      // A structural/schema error is not recoverable at the row level.
      if (r.slice(3).some((c,i) => String(c ?? "").trim() && !header[i+3]))
        throw new Error("Row " + row + ": unexpected value outside named columns");
      const name = String(r[0] ?? "").trim(), price = parsePrice(r[1]);
      const desc = String(r[2] ?? "");
      if (!name || price === null) {
        issues.push({row, reason: !name ? "Missing item name" : "Invalid or blank price"});
        // A row without a valid price may have been a heading. Do not assume
        // the rows that follow belong to the preceding confirmed category.
        rows.push({invalid:true,boundary:price===null || price===0,sourceRow:row});
        continue;
      }
      if (price===0) {
        rows.push({name,price,desc,available:true,diet:"",spicy:null,tag:"",sourceRow:row});
        continue;
      }
      try {
        rows.push({name,price,desc,available:availableValue(r[col("available")]),
          diet:kind === "food" ? dietValue(r[col("type")]) : "",
          spicy:kind === "food" ? spicyValue(r[col("spicy")]) : null,
          tag:String(r[col("tag")] ?? "").trim(),sourceRow:row});
      } catch(e) {
        issues.push({row,reason:e.message});
        // Positive price proves this was an item, not a category heading.
        rows.push({invalid:true,boundary:false,sourceRow:row});
      }
    }
    return {rows,issues};
  }
  function makeGroups(kind, list) {
    const counts = new Map(), groups = [];
    function group(name, uncertain = false) {
      const countKey = uncertain ? "__unconfirmed__" : "normal:" + name;
      const n = (counts.get(countKey) || 0) + 1;
      counts.set(countKey,n);
      return { name, uncertain, id: uncertain ? "unconfirmed-" + kind + "-" + n : "category-" + kind + "-" + encodeURIComponent(name || "uncategorized") + "-" + n, items: [] };
    }
    let g, uncertain = false;
    const itemCounts = new Map();
    for (const row of list) {
      if (row.invalid) {
        if (row.boundary) { g = null; uncertain = true; }
        continue;
      }
      if (row.price === 0) { g = group(row.name); groups.push(g); uncertain = false; continue; }
      if (!g) { g = group(uncertain ? "Category not confirmed" : "", uncertain); groups.push(g); }
      const countKey = g.id + "|" + row.name;
      const count = (itemCounts.get(countKey) || 0) + 1; itemCounts.set(countKey,count);
      g.items.push({...row, key: countKey + "|" + count});
    }
    // Sort only within each category; ties retain original spreadsheet order.
    for (const g of groups) g.items.sort((a,b) => b.price - a.price || a.sourceRow - b.sourceRow);
    return groups;
  }
  function el(tag, className, text) {
    const e = document.createElement(tag);
    if (className) e.className = className;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  function query() { return fold(search.value); }
  function relevantKinds() { return query() ? types : [tab]; }
  function filteredGroups(kind, q) {
    return states[kind].groups.map(g => {
      let items = g.items;
      if (q) {
        if (!fold(g.name).includes(q)) items = items.filter(i => fold([i.name,i.desc,i.tag].join(" ")).includes(q));
      } else if (kind === "food" && diet !== "all") items = items.filter(i => diet === "spicy" ? i.spicy === true : i.diet === diet);
      return {...g, items};
    }).filter(g => {
      if (g.items.length) return true;
      if (q) return Boolean(g.name && fold(g.name).includes(q));
      return !(kind === "food" && diet !== "all");
    });
  }
  function stickyHeight() { document.documentElement.style.setProperty("--sticky-height", sticky.getBoundingClientRect().height + "px"); }
  function setActive(id, keepVisible = true) {
    if (id === activeId && nav.querySelector("[aria-current]")) return;
    activeId = id;
    for (const link of nav.querySelectorAll("button")) {
      if (link.dataset.target === id) {
        link.setAttribute("aria-current", "location");
        if (keepVisible) {
          const l = link.getBoundingClientRect(), n = nav.getBoundingClientRect();
          if (l.left < n.left || l.right > n.right) nav.scrollLeft += l.left - n.left - (n.width - l.width)/2;
        }
      } else link.removeAttribute("aria-current");
    }
  }
  function highlightVisible() {
    scrollFrame = 0;
    if (nav.hidden) return;
    const sections = [...menu.querySelectorAll(".category-group[id]")];
    if (!sections.length || window.scrollY <= 3) { setActive("all"); return; }
    const top = sticky.getBoundingClientRect().bottom + 12;
    let current = sections[0];
    for (const sec of sections) { if (sec.getBoundingClientRect().top <= top) current = sec; else break; }
    if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 3) current = sections.at(-1);
    setActive(current.id);
  }
  function requestHighlight() { if (!scrollFrame) scrollFrame = requestAnimationFrame(highlightVisible); }
  function jump(id) {
    if (id === "all") { window.scrollTo(0,0); setActive("all"); return; }
    const target = document.getElementById(id);
    if (target) {
      const y = window.scrollY + target.getBoundingClientRect().top - sticky.getBoundingClientRect().height - 4;
      window.scrollTo({top: Math.max(0,y), behavior:"auto"});
      setActive(id);
    }
  }
  function updateStatus() {
    const kinds = relevantKinds();
    const stale = [], unavailable = [], loading = [];
    for (const k of kinds) {
      const phase = states[k].phase;
      if (phase === "stale") stale.push(label(k));
      else if (phase === "unavailable" || phase === "unconfigured") unavailable.push(label(k));
      else if (phase === "loading") loading.push(label(k));
    }
    const parts = [];
    if (stale.length) parts.push(stale.join(" & ") + ": showing the last live menu from this visit; updates temporarily unavailable.");
    for (const k of kinds) {
      const n = states[k].issues.length;
      if (n) {
        let warning = label(k) + ": " + n + (n===1 ? " invalid row hidden." : " invalid rows hidden.");
        if (states[k].groups.some(g=>g.uncertain)) warning += " Some items have no confirmed category.";
        parts.push(warning);
      }
    }
    if (unavailable.length) parts.push(unavailable.join(" & ") + ": live menu unavailable.");
    if (loading.length && kinds.length > 1) parts.push("Loading " + loading.join(" & ") + "…");
    if (parts.length) {
      status.className = "connection-status warning";
      status.textContent = parts.join(" ");
      status.hidden = false;
    } else if (!loading.length && kinds.every(k => states[k].signature)) {
      status.className = "connection-status live";
      status.textContent = "Live menu";
      status.hidden = false;
    } else status.hidden = true;
  }
  function updateControls() {
    const global = Boolean(query());
    const title = (tab === "food" ? "FOOD MENU" : "DRINKS MENU") + " — Daily All Day Mumbai";
    $("menu-title").textContent = title;
    document.title = title;
    panel.hidden = !searchOpen;
    toggle.setAttribute("aria-expanded", String(searchOpen));
    toggle.setAttribute("aria-label", searchOpen ? "Close search" : "Search both menus");
    $("food-tab").setAttribute("aria-pressed",String(tab==="food"));
    $("liquor-tab").setAttribute("aria-pressed",String(tab==="liquor"));
    dietPanel.hidden = global || tab !== "food";
    for (const d of filters) $("diet-"+d).setAttribute("aria-pressed",String(diet===d));
    clear.hidden = !search.value;
    updateStatus();
  }
  function makeCard(item, id) {
    const card = el("div","card"+(item.available ? "" : " sold-out"));
    card.dataset.itemKey = item.key;
    const row = el(item.desc ? "button" : "div","item");
    const main = el("span","item-main"), info = el("span","item-info");
    if (item.diet) {
      const marker = el("span","diet-marker "+item.diet);
      marker.setAttribute("role","img");
      marker.setAttribute("aria-label",item.diet==="veg" ? "Vegetarian" : "Non-vegetarian");
      marker.title = item.diet==="veg" ? "Vegetarian" : "Non-vegetarian";
      main.append(marker);
    }
    info.append(el("span","name",item.name));
    const badges = el("span","item-badges");
    if (item.spicy === true) badges.append(el("span","spicy-badge","Spicy"));
    if (item.tag) badges.append(el("span","tag",item.tag));
    if (!item.available) badges.append(el("span","sold-badge","Sold out"));
    if (badges.children.length) info.append(badges);
    main.append(info);
    const end=el("span","item-end");
    end.append(el("span","price","₹"+item.price));
    if (item.desc) {
      const arrow = el("span","chevron"); arrow.setAttribute("aria-hidden","true"); end.append(arrow);
    }
    row.append(main,end);
    card.append(row);
    if (item.desc) {
      row.type = "button";
      const desc = el("div","desc",item.desc);
      desc.id = "description-" + id;
      desc.hidden = !opened.has(item.key);
      row.setAttribute("aria-expanded",String(!desc.hidden));
      row.setAttribute("aria-controls",desc.id);
      row.addEventListener("click", () => {
        desc.hidden = !desc.hidden;
        row.setAttribute("aria-expanded",String(!desc.hidden));
        if (desc.hidden) opened.delete(item.key); else opened.add(item.key);
        requestHighlight();
      });
      card.append(desc);
    }
    return card;
  }
  function render(preserveScroll = false) {
    const q = query(), global = Boolean(q);
    const top = sticky.getBoundingClientRect().bottom;
    const anchor = preserveScroll && window.scrollY > 0
      ? [...menu.querySelectorAll(".card")].find(card => card.getBoundingClientRect().bottom > top) : null;
    const anchorKey = anchor?.dataset.itemKey, offset = anchor?.getBoundingClientRect().top;
    const navScroll = nav.scrollLeft;
    const nf = document.createDocumentFragment(), mf = document.createDocumentFragment();
    let count = 0, sectionCount = 0;
    for (const kind of relevantKinds()) {
      const gs = filteredGroups(kind,q);
      if (!gs.length) continue;
      if (global) mf.append(el("h2","menu-type-heading",label(kind)));
      if (!global && gs.some(g => g.name)) {
        const all=el("button","","All");
        all.type="button"; all.dataset.target="all";
        if (activeId==="all" || !activeId) all.setAttribute("aria-current","location");
        all.addEventListener("click",()=>jump("all")); nf.append(all);
      }
      for (const g of gs) {
        if (g.name && !global) {
          const b=el("button","",g.name);
          b.type="button"; b.dataset.target=g.id;
          if (g.id===activeId) b.setAttribute("aria-current","location");
          b.addEventListener("click",()=>jump(g.id)); nf.append(b);
        }
        const section=el("section","category-group");
        if (g.name) {
          section.id=g.id;
          section.append(el(global?"h3":"h2","category",g.name));
        }
        for (const item of g.items) section.append(makeCard(item,++count));
        mf.append(section); sectionCount++;
      }
    }
    if (!sectionCount) {
      const ss=relevantKinds().map(k=>states[k]);
      const waiting=ss.some(s=>s.phase==="loading");
      const none=ss.every(s=>!s.signature);
      let message;
      if (waiting) message=global?"Searching live menus…":"Loading live menu…";
      else if (none) message=ss.every(s=>s.phase==="unconfigured")?"Live menu is not configured.":"Live menu temporarily unavailable. Retrying automatically.";
      else if (global) message="No matching items in the currently available menus.";
      else if (tab==="food" && diet!=="all") message=diet==="spicy" ? "No items marked spicy." : "No items marked with this dietary type.";
      else message="No menu items available.";
      mf.append(el("p","message",message));
    }
    nav.replaceChildren(nf);
    nav.hidden = global || !nav.children.length;
    nav.scrollLeft=navScroll;
    menu.replaceChildren(mf);
    result.textContent = global && sectionCount ? count + (count===1?" matching item":" matching items") + " across Food & Drinks" : "";
    result.hidden=!result.textContent;
    updateControls(); stickyHeight(); requestHighlight();
    if (anchorKey) {
      const replacement=[...menu.querySelectorAll(".card")].find(c=>c.dataset.itemKey===anchorKey);
      if (replacement && window.scrollY>0) window.scrollBy(0,replacement.getBoundingClientRect().top-offset);
    }
  }
  function resetView() {activeId="all"; nav.scrollLeft=0; render(); window.scrollTo(0,0);}
  function selectTab(kind) {
    tab=kind; diet="all"; search.value=""; searchOpen=false;
    // Preserve the current route and QR URL; remember tab in the optional query parameter.
    try {const url=new URL(location.href);url.searchParams.set("menu",kind);history.replaceState(null,"",url.href);} catch {}
    resetView();
  }
  $("food-tab").addEventListener("click",()=>selectTab("food"));
  $("liquor-tab").addEventListener("click",()=>selectTab("liquor"));
  for (const d of filters) $("diet-"+d).addEventListener("click",()=>{diet=d;resetView();});
  toggle.addEventListener("click",()=>{
    searchOpen=!searchOpen;
    if (!searchOpen) {search.value="";resetView();}
    else {updateControls();stickyHeight();search.focus();requestHighlight();}
  });
  search.addEventListener("input",()=>{searchOpen=true;resetView();});
  clear.addEventListener("click",()=>{search.value="";resetView();search.focus();});
  search.addEventListener("keydown",ev=>{if(ev.key==="Escape"){searchOpen=false;search.value="";resetView();toggle.focus();}});
  window.addEventListener("scroll", requestHighlight, {passive:true});
  window.addEventListener("resize",()=>{stickyHeight();requestHighlight();});
  if ("ResizeObserver" in window) new ResizeObserver(()=>{stickyHeight();requestHighlight();}).observe(sticky);
  window.addEventListener("menu:before-version-reload",()=>{
    try {sessionStorage.setItem(pageKey,JSON.stringify({savedAt:Date.now(),tab,diet,query:search.value,open:searchOpen,
      scroll:window.scrollY,navScroll:nav.scrollLeft,expanded:[...opened]}));} catch {}
  });
  function maybeRestore() {
    if (restoreView && relevantKinds().every(k=>states[k].phase!=="loading")) {
      restoreView=false;
      requestAnimationFrame(()=>{
        window.scrollTo(0,Number(initialView.scroll)||0);
        nav.scrollLeft=Number(initialView.navScroll)||0;
        requestHighlight();
      });
    }
  }
  async function fetchMenu(kind) {
    const state=states[kind];
    if (!state.source || state.busy || document.hidden) return;
    state.busy=true;
    // On a retry keep the message accurate, but never replace valid rows with blanks.
    if (!state.signature && state.phase!=="loading") {
      state.phase="loading";
      if (relevantKinds().includes(kind)) render(true);
    }
    const controller=new AbortController();
    const timeout=setTimeout(()=>controller.abort(),Math.max(3000,Number(config.requestTimeoutMs)||12000));
    let changed=false;
    const prevPhase=state.phase;
    try {
      const url=new URL(state.source);
      if(url.protocol!=="https:") throw new Error("Menu URL must use HTTPS");
      url.searchParams.set("_menu_fresh",Date.now().toString());
      const res=await fetch(url.href,{cache:"no-store",credentials:"omit",signal:controller.signal,redirect:"follow"});
      if(!res.ok) throw new Error("Menu request failed");
      const data=await res.text();
      if(data.length>5000000) throw new Error("Menu response too large");
      const next=validate(parseCSV(data),kind);
      const sig=JSON.stringify(next);
      changed=sig!==state.signature;
      if(changed) {
        state.groups=makeGroups(kind,next.rows);
        state.issues=next.issues;
        state.signature=sig;
        if (next.issues.length) console.warn(label(kind)+" menu row validation:", next.issues);
      }
      state.phase="live";
    } catch(err) {
      state.phase=state.signature?"stale":"unavailable";
      console.warn(label(kind)+" live menu refresh failed:",err.message);
    } finally {
      clearTimeout(timeout); state.busy=false;
      if (relevantKinds().includes(kind)) {
        if (changed || prevPhase!==state.phase) render(true);
        else updateStatus();
        maybeRestore();
      }
    }
  }
  function refresh() {return Promise.all(types.map(fetchMenu));}
  render();
  maybeRestore();
  refresh();
  setInterval(refresh,interval);
  document.addEventListener("visibilitychange",()=>{if(!document.hidden) refresh();});
  window.addEventListener("online",refresh);
})();
