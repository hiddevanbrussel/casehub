const fs = require("fs");
const path = require("path");
const config = require("../config");
const { encrypt, decrypt } = require("./crypto");
const { slugFile } = require("./format");

const tokenCache = new Map();
const MAX_PAYLOAD_PARTIES = 50;
// Create refuses a batch call over 15 MB; stay under it with room for headers.
const MAX_BATCH_BYTES = 15 * 1024 * 1024;
const BATCH_BYTE_BUDGET = Math.floor(MAX_BATCH_BYTES * 0.9);

function tokenKey(settings) {
  return `${settings.baseUrl}|${settings.clientId}|${settings.unitId}`;
}

function stripSlash(url) {
  return String(url || "").replace(/\/+$/, "");
}

function normalizeKey(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function toIso8601(value) {
  if (value == null || value === "") return "";
  const text = String(value).trim();
  const day = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (day) return `${day[1]}-${day[2]}-${day[3]}T00:00:00`;
  if (/^\d{4}-\d{2}-\d{2}T/.test(text)) return text;
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) return text;
  return date.toISOString();
}

function asIso8601Dates(value) {
  if (Array.isArray(value)) return value.map(asIso8601Dates);
  if (!value || typeof value !== "object") {
    return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
      ? toIso8601(value)
      : value;
  }
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = asIso8601Dates(item);
  }
  return out;
}

function createSettings(store) {
  const meta = store.meta().create || {};
  return {
    slug: store.slug || "",
    baseUrl: stripSlash(meta.baseUrl || process.env.CREATE_BASE_URL || "https://app.omnidocs.cloud"),
    clientId: meta.clientId || process.env.CREATE_CLIENT_ID || "",
    clientSecret: decrypt(meta.clientSecretEnc || "") || process.env.CREATE_CLIENT_SECRET || "",
    organizationId: meta.organizationId || process.env.CREATE_ORGANIZATION_ID || "",
    unitId: meta.unitId || process.env.CREATE_UNIT_ID || "",
    contentSourceId: meta.contentSourceId || process.env.CREATE_CONTENT_SOURCE_ID || "",
    publicBaseUrl: stripSlash(meta.publicBaseUrl || process.env.PUBLIC_BASE_URL || ""),
    authDomain: String(meta.authDomain || process.env.CREATE_AUTH_DOMAIN || "").trim(),
    lockNavigation: meta.lockNavigation === true
      || String(process.env.CREATE_LOCK_NAVIGATION || "").toLowerCase() === "true"
      || String(process.env.CREATE_LOCK_NAVIGATION || "") === "1",
    lastSyncAt: meta.lastSyncAt || "",
    lastError: meta.lastError || "",
    lastWebhookAt: meta.lastWebhookAt || "",
    lastWebhookStatus: meta.lastWebhookStatus || "",
    lastWebhookPath: meta.lastWebhookPath || "",
    lastWebhookDetail: meta.lastWebhookDetail || "",
    hasSecret: Boolean(meta.clientSecretEnc || process.env.CREATE_CLIENT_SECRET),
    active: meta.active !== false,
  };
}

function asFlag(value) {
  const last = Array.isArray(value) ? value[value.length - 1] : value;
  return last === true || last === "1" || last === "on" || last === "ja";
}

function canAuthenticate(settings) {
  return Boolean(settings?.baseUrl && settings?.clientId && settings?.clientSecret);
}

function configured(settings) {
  return Boolean(settings.baseUrl && settings.clientId && settings.clientSecret && settings.unitId && settings.contentSourceId);
}

function enabled(settings) {
  return configured(settings) && settings.active !== false;
}

function createSummary(settings, translate) {
  const label = typeof translate === "function"
    ? translate
    : ((key) => ({ "create.clientConfigured": "Client configured", "create.clientMissing": "Client missing" }[key] || key));
  if (!configured(settings)) return "—";
  const host = settings.baseUrl.replace(/^https?:\/\//, "");
  if (settings.hasSecret || settings.clientId) return host;
  return `${host} · ${label("create.clientMissing")}`;
}

function saveCreateSettings(store, input, actor) {
  const current = store.meta().create || {};
  const nextSecret = String(input.clientSecret || "").trim();
  store.patchCreate(
    {
      baseUrl: stripSlash(input.baseUrl || "https://app.omnidocs.cloud"),
      clientId: String(input.clientId || "").trim(),
      clientSecretEnc: nextSecret ? encrypt(nextSecret) : current.clientSecretEnc || "",
      organizationId: String(input.organizationId || "").trim(),
      unitId: String(input.unitId || "").trim(),
      contentSourceId: String(input.contentSourceId || "").trim(),
      publicBaseUrl: stripSlash(input.publicBaseUrl || ""),
      authDomain: String(input.authDomain || "").trim(),
      lockNavigation: asFlag(input.lockNavigation),
    },
    actor,
    "Create-koppeling bijgewerkt"
  );
  tokenCache.clear();
}

function asResourceList(body) {
  if (Array.isArray(body)) return body;
  if (Array.isArray(body?.items)) return body.items;
  if (Array.isArray(body?.value)) return body.value;
  return [];
}

function resourceOption(item) {
  const id = String(item?.id || "").trim();
  if (!id) return null;
  const name = String(item?.name || "").trim();
  return { id, name: name || id, status: item?.status || "" };
}

async function listOrganizations(settings) {
  const body = await createRequest(settings, "/api/v1/organizations");
  return asResourceList(body).map(resourceOption).filter(Boolean);
}

async function listUnits(settings, organizationId) {
  const orgId = String(organizationId || settings.organizationId || "").trim();
  if (!orgId) return [];
  const body = await createRequest(settings, `/api/v1/organizations/${encodeURIComponent(orgId)}/units`);
  return asResourceList(body).map(resourceOption).filter(Boolean);
}

async function loadOrganizationCatalog(settings, organizationId) {
  if (!canAuthenticate(settings)) {
    return { organizations: [], units: [], organizationId: "", error: "", needsCredentials: true };
  }
  try {
    const organizations = await listOrganizations(settings);
    let selectedOrg = String(organizationId || settings.organizationId || "").trim();
    if (!selectedOrg && organizations.length === 1) selectedOrg = organizations[0].id;
    const units = selectedOrg ? await listUnits(settings, selectedOrg) : [];
    return {
      organizations,
      units,
      organizationId: selectedOrg,
      error: "",
      needsCredentials: false,
    };
  } catch (err) {
    return {
      organizations: [],
      units: [],
      organizationId: String(organizationId || settings.organizationId || "").trim(),
      error: err.message || String(err),
      needsCredentials: false,
    };
  }
}

async function parseError(res) {
  const text = (await res.text()).trim();
  try {
    const json = JSON.parse(text);
    const detail = json.detail || json.title || json.message;
    if (detail) return `${res.status} ${detail}`;
  } catch {
    // A gateway rejection (oversized body, proxy error) answers with HTML, not JSON.
  }
  const plain = text.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  return plain ? `${res.status} ${plain.slice(0, 200)}` : `${res.status} ${res.statusText}`;
}

async function getToken(settings, force = false) {
  const key = tokenKey(settings);
  const cachedToken = tokenCache.get(key);
  if (!force && cachedToken && cachedToken.expiresAt > Date.now() + 5000) {
    return cachedToken.accessToken;
  }
  const auth = Buffer.from(`${settings.clientId}:${settings.clientSecret}`).toString("base64");
  const res = await fetch(`${settings.baseUrl}/api/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: settings.clientId,
      client_secret: settings.clientSecret,
    }),
  });
  if (!res.ok) throw new Error(`OAuth token failed: ${await parseError(res)}`);
  const body = await res.json();
  const nextToken = {
    accessToken: body.access_token,
    expiresAt: Date.now() + Math.max(30, Number(body.expires_in || 3600) - 60) * 1000,
  };
  tokenCache.set(key, nextToken);
  return nextToken.accessToken;
}

async function createRequest(settings, path, options = {}, retry = true) {
  const token = await getToken(settings);
  const res = await fetch(`${settings.baseUrl}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {}),
    },
  });
  if (res.status === 401 && retry) {
    tokenCache.delete(tokenKey(settings));
    return createRequest(settings, path, options, false);
  }
  if (!res.ok) throw new Error(await parseError(res));
  if (res.status === 204) return null;
  return res.json();
}

async function searchRecipes(settings, { name } = {}) {
  const params = new URLSearchParams();
  if (name) params.set("name", name);
  const query = params.toString();
  const path = `/api/v1/units/${encodeURIComponent(settings.unitId)}/content-sources/${encodeURIComponent(settings.contentSourceId)}/recipes/search${query ? `?${query}` : ""}`;
  const recipes = await createRequest(settings, path);
  return Array.isArray(recipes) ? recipes : [];
}

function recipeFields(recipe) {
  if (Array.isArray(recipe.fields) && recipe.fields.length) return recipe.fields;
  const fields = [];
  for (const group of recipe.form?.groups || []) {
    for (const component of group.formComponents || []) {
      fields.push({
        key: component.key || component.name || component.itemId,
        title: component.title || component.name || component.key,
        required: Boolean(component.required),
        type: component.formComponentType || "TextField",
      });
    }
  }
  return fields.filter((f) => f.key);
}

function stakeholders(zaak) {
  const list = [];
  for (const persoon of zaak?.personen || []) {
    if (!persoon?.id) continue;
    list.push({
      key: `persoon:${persoon.id}`,
      kind: "persoon",
      id: persoon.id,
      name: persoon.naam || "",
      persoon,
      bedrijf: persoon.bedrijf || null,
    });
  }
  for (const bedrijf of zaak?.bedrijven || []) {
    if (!bedrijf?.id) continue;
    list.push({
      key: `bedrijf:${bedrijf.id}`,
      kind: "bedrijf",
      id: bedrijf.id,
      name: bedrijf.handelsnaam || "",
      persoon: null,
      bedrijf,
    });
  }
  return list;
}

function pickStakeholders(zaak, keys) {
  const all = stakeholders(zaak);
  const wanted = new Set((Array.isArray(keys) ? keys : keys ? [keys] : []).map(String).filter(Boolean));
  if (!wanted.size) return all;
  // Cases with too many stakeholders to list offer one "everyone of this kind" option.
  const kinds = new Set(["persoon", "bedrijf"].filter((kind) => wanted.has(`alle:${kind}`)));
  if (kinds.size) return all.filter((item) => kinds.has(item.kind) || wanted.has(item.key));
  const picked = all.filter((item) => wanted.has(item.key));
  return picked.length ? picked : all;
}

function sameKindTargets(list) {
  if (!Array.isArray(list) || !list.length) return [];
  const kinds = new Set(list.map((item) => item.kind));
  if (kinds.size > 1) return [];
  return list;
}

function persoonFields(persoon) {
  if (!persoon) return {};
  const adres = persoon.adres || [persoon.straat, persoon.huisnummer].filter(Boolean).join(" ");
  return {
    id: persoon.id || "",
    nummer: persoon.nummer || "",
    naam: persoon.naam || "",
    voornaam: persoon.voornaam || "",
    tussenvoegsel: persoon.tussenvoegsel || "",
    achternaam: persoon.achternaam || "",
    geslacht: persoon.geslacht || "",
    email: persoon.email || "",
    telefoon: persoon.telefoon || "",
    geboortedatum: persoon.geboortedatum || "",
    straat: persoon.straat || "",
    huisnummer: persoon.huisnummer || "",
    adres,
    postcode: persoon.postcode || "",
    plaats: persoon.plaats || "",
    land: persoon.land || "",
  };
}

function bedrijfFields(bedrijf) {
  if (!bedrijf) return {};
  return {
    id: bedrijf.id || "",
    nummer: bedrijf.nummer || "",
    handelsnaam: bedrijf.handelsnaam || "",
    naam: bedrijf.handelsnaam || "",
    kvk: bedrijf.kvk || "",
    email: bedrijf.email || "",
    telefoon: bedrijf.telefoon || "",
    adres: bedrijf.adres || "",
    postcode: bedrijf.postcode || "",
    plaats: bedrijf.plaats || "",
  };
}

function zaakFields(zaak) {
  return {
    id: zaak.id || "",
    zaaknummer: zaak.zaaknummer || "",
    titel: zaak.titel || "",
    omschrijving: zaak.omschrijving || "",
    status: zaak.statusLabel || zaak.status || "",
    prioriteit: zaak.prioriteitLabel || zaak.prioriteit || "",
    deadline: zaak.deadline || "",
    startdatum: zaak.startdatum || "",
    referentie: zaak.referentie || "",
    zaaktype: zaak.zaaktype || "",
    behandelaar: zaak.behandelaarNaam || "",
    voortgang: zaak.voortgang ?? "",
  };
}

function assignFlat(values, obj, prefix = "") {
  if (!obj || typeof obj !== "object") return;
  for (const [key, value] of Object.entries(obj)) {
    if (value == null || typeof value === "object") continue;
    const nk = normalizeKey(`${prefix}${key}`);
    if (value !== "" || values[nk] == null) values[nk] = value;
  }
}

function textField(value) {
  return String(value || "").trim();
}

function orgFields(meta = {}) {
  const org = meta && typeof meta.org === "object" && meta.org ? meta.org : {};
  const naam = textField(org.naam) || textField(meta.orgName);
  return {
    naam,
    kvk: textField(org.kvk),
    btw: textField(org.btw),
    email: textField(org.email),
    telefoon: textField(org.telefoon),
    website: textField(org.website),
    adres: textField(org.adres),
    postcode: textField(org.postcode),
    plaats: textField(org.plaats),
    land: textField(org.land),
  };
}

function parseOrgInput(input) {
  const src = input && typeof input === "object" ? input : {};
  return {
    naam: textField(src.naam),
    kvk: textField(src.kvk),
    btw: textField(src.btw),
    email: textField(src.email),
    telefoon: textField(src.telefoon),
    website: textField(src.website),
    adres: textField(src.adres),
    postcode: textField(src.postcode),
    plaats: textField(src.plaats),
    land: textField(src.land),
  };
}

function applyOrg(values, data, meta) {
  const org = orgFields(meta);
  data.organisatie = org;
  data.afzender = org;
  assignFlat(values, org, "organisatie");
  assignFlat(values, org, "afzender");
  assignFlat(values, org, "organisation");
  assignFlat(values, org, "sender");
}

const IMAGE_MIME = /^image\//i;
const IMAGE_EXT = /\.(jpe?g|png|gif|webp)$/i;
const MIME_BY_EXT = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp" };

function imageMime(file) {
  if (IMAGE_MIME.test(file?.mime || "")) return file.mime;
  const ext = String(file?.naam || "").split(".").pop().toLowerCase();
  return MIME_BY_EXT[ext] || "application/octet-stream";
}

// Images are stored as attachments; templates receive them inline as a data URI.
function caseImages(zaak, dataDir) {
  const files = (zaak?.bijlagen || [])
    .filter((file) => IMAGE_MIME.test(file.mime || "") || IMAGE_EXT.test(file.naam || ""))
    .sort((a, b) => String(a.at || "").localeCompare(String(b.at || "")));
  const dir = path.join(dataDir || config.dataDir, "uploads");
  const images = [];
  for (const file of files) {
    let buffer;
    try {
      buffer = fs.readFileSync(path.join(dir, file.stored));
    } catch {
      continue;
    }
    const mime = imageMime(file);
    images.push({
      naam: file.naam || "",
      mime,
      grootte: buffer.length,
      base64: `data:${mime};base64,${buffer.toString("base64")}`,
    });
  }
  return images;
}

function assignImages(values, data, images) {
  if (!images.length) return;
  data.afbeeldingen = images;
  images.forEach((image, index) => {
    const n = index + 1;
    values[`afbeelding${n}`] = image.base64;
    values[`image${n}`] = image.base64;
    data[`afbeelding${n}`] = image.base64;
    data[`image${n}`] = image.base64;
  });
}

function prefillData(zaak, recipe, party = {}, meta = {}, { dataDir, images } = {}) {
  const persoon = Object.prototype.hasOwnProperty.call(party, "persoon") ? party.persoon : zaak.personen?.[0];
  const bedrijf = Object.prototype.hasOwnProperty.call(party, "bedrijf")
    ? party.bedrijf
    : (persoon?.bedrijf || zaak.bedrijven?.[0]);
  const zaakCore = zaakFields(zaak);
  const persoonData = persoonFields(persoon);
  const bedrijfData = bedrijfFields(bedrijf);
  const betrokkene = persoon
    ? {
        soort: "persoon",
        ...persoonData,
        bedrijf: bedrijfData.handelsnaam || "",
        company: bedrijfData.handelsnaam || "",
        kvk: bedrijfData.kvk || "",
      }
    : bedrijf
      ? { soort: "bedrijf", ...bedrijfData }
      : {};
  // A case can hold thousands of parties. Listing them all would blow up every
  // payload in a mass mailing, so past a workable size only the total goes along.
  const allePersonen = zaak.personen || [];
  const alleBedrijven = zaak.bedrijven || [];
  const zaakData = {
    ...zaakCore,
    personen: allePersonen.length > MAX_PAYLOAD_PARTIES ? [] : allePersonen.map(persoonFields),
    personenAantal: allePersonen.length,
    bedrijven: alleBedrijven.length > MAX_PAYLOAD_PARTIES ? [] : alleBedrijven.map(bedrijfFields),
    bedrijvenAantal: alleBedrijven.length,
  };

  const values = {
    casenumber: zaakCore.zaaknummer,
    caseid: zaakCore.zaaknummer,
    title: zaakCore.titel,
    description: zaakCore.omschrijving,
    enddate: zaakCore.deadline,
    startdate: zaakCore.startdatum,
    reference: zaakCore.referentie,
    type: zaakCore.zaaktype,
    assignee: zaakCore.behandelaar,
    person: persoonData.naam || "",
    name: persoonData.naam || bedrijfData.handelsnaam || zaakCore.titel,
    firstname: persoonData.voornaam || "",
    lastname: persoonData.achternaam || "",
    phone: persoonData.telefoon || bedrijfData.telefoon || "",
    address: persoonData.adres || bedrijfData.adres || "",
    city: persoonData.plaats || bedrijfData.plaats || "",
    company: bedrijfData.handelsnaam || "",
  };
  assignFlat(values, zaakCore);
  assignFlat(values, bedrijfData);
  assignFlat(values, persoonData);
  assignFlat(values, betrokkene);
  assignFlat(values, zaakCore, "zaak");
  assignFlat(values, persoonData, "persoon");
  assignFlat(values, bedrijfData, "bedrijf");
  assignFlat(values, betrokkene, "betrokkene");

  const data = {
    ...zaakCore,
    naam: values.name,
    persoon: persoonData.naam || "",
    email: persoonData.email || bedrijfData.email || "",
    telefoon: persoonData.telefoon || bedrijfData.telefoon || "",
    adres: persoonData.adres || bedrijfData.adres || "",
    plaats: persoonData.plaats || bedrijfData.plaats || "",
    postcode: persoonData.postcode || bedrijfData.postcode || "",
    bedrijf: bedrijfData.handelsnaam || "",
    kvk: bedrijfData.kvk || "",
    zaak: zaakData,
    betrokkene,
  };
  applyOrg(values, data, meta);
  assignImages(values, data, images || caseImages(zaak, dataDir));

  for (const field of recipeFields(recipe)) {
    const hit = values[normalizeKey(field.key)] ?? values[normalizeKey(field.title)];
    if (hit != null && hit !== "") data[field.key] = hit;
  }
  return asIso8601Dates(data);
}

function prefillEmployee(werknemer, recipe, meta = {}) {
  const values = {
    personeelsnummer: werknemer.personeelsnummer || "",
    staffnumber: werknemer.personeelsnummer || "",
    employeeid: werknemer.personeelsnummer || "",
    voornaam: werknemer.voornaam || "",
    achternaam: werknemer.achternaam || "",
    firstname: werknemer.voornaam || "",
    lastname: werknemer.achternaam || "",
    naam: werknemer.naam || "",
    name: werknemer.naam || "",
    email: werknemer.email || "",
    aanhef: { heer: "De heer", mevrouw: "Mevrouw" }[werknemer.aanhef] || werknemer.aanhef || "",
    salutation: { heer: "De heer", mevrouw: "Mevrouw" }[werknemer.aanhef] || werknemer.aanhef || "",
    geboortedatum: werknemer.geboortedatum || "",
    dateofbirth: werknemer.geboortedatum || "",
    straat: werknemer.straat || "",
    street: werknemer.straat || "",
    huisnummer: werknemer.huisnummer || "",
    housenumber: werknemer.huisnummer || "",
    postcode: werknemer.postcode || "",
    plaats: werknemer.plaats || "",
    city: werknemer.plaats || "",
    adres: [werknemer.straat, werknemer.huisnummer].filter(Boolean).join(" "),
    address: [werknemer.straat, werknemer.huisnummer].filter(Boolean).join(" "),
    datumindiensttreding: werknemer.datumIndiensttreding || "",
    startdate: werknemer.datumIndiensttreding || "",
    functiebenaming: werknemer.functiebenaming || "",
    jobtitle: werknemer.functiebenaming || "",
    inschaling: werknemer.inschaling || "",
    scale: werknemer.inschaling || "",
    salaris: werknemer.salaris || "",
    salary: werknemer.salaris || "",
    leaseauto: werknemer.leaseauto ? "ja" : "nee",
    companycar: werknemer.leaseauto ? "yes" : "no",
    vestiging: werknemer.vestiging || "",
    location: werknemer.vestiging || "",
    afdeling: werknemer.afdeling || werknemer.vestiging || "",
    department: werknemer.afdeling || werknemer.vestiging || "",
  };
  const data = { ...values };
  applyOrg(values, data, meta);
  for (const field of recipeFields(recipe)) {
    const hit = values[normalizeKey(field.key)] ?? values[normalizeKey(field.title)];
    if (hit != null && hit !== "") data[field.key] = hit;
  }
  return asIso8601Dates(data);
}

async function testConnection(settings) {
  await getToken(settings, true);
  const recipes = await searchRecipes(settings);
  return { ok: true, recipes: recipes.length };
}

function requestOrigin(req) {
  if (!req || typeof req.get !== "function") return "";
  const proto = String(req.get("x-forwarded-proto") || req.protocol || "http")
    .split(",")[0]
    .trim();
  const host = String(req.get("x-forwarded-host") || req.get("host") || "")
    .split(",")[0]
    .trim();
  if (!host) return "";
  return stripSlash(`${proto}://${host}`);
}

function publicOrigin(req, settings) {
  const configured = stripSlash(settings?.publicBaseUrl || "");
  if (configured) return configured;
  return requestOrigin(req);
}

function webhookPayload(webhookUrl, webhookHeaders) {
  if (!webhookUrl) return undefined;
  const hook = { url: webhookUrl, requestType: "Post" };
  if (webhookHeaders) hook.headers = webhookHeaders;
  return { onSuccess: [hook], onError: [hook] };
}

function prepareWebhook(req, settings, job) {
  const origin = publicOrigin(req, settings);
  const webhookUrl = webhookUrlFor(settings, job, origin);
  return {
    origin,
    webhookUrl,
    webhookHeaders: webhookUrl && job?.token ? { "X-Zaakhub-Token": job.token } : undefined,
    returnUrl: navigateToUriForJob(origin, job),
  };
}

function returnPathForJob(job) {
  if (job?.zaakId) return `/zaken?focus=${encodeURIComponent(job.zaakId)}&peekTab=docs`;
  if (job?.werknemerId) return `/werknemers/${job.werknemerId}?tab=documents`;
  return "/";
}

function navigateToUriForJob(origin, job) {
  const path = returnPathForJob(job);
  const base = stripSlash(origin || "");
  return base ? `${base}${path}` : path;
}

function firstNonEmpty(...values) {
  for (const value of values) {
    const text = String(value || "").trim();
    if (text) return text;
  }
  return "";
}

function pickUri(obj) {
  if (!obj || typeof obj !== "object") return "";
  const map = {};
  for (const [key, value] of Object.entries(obj)) map[String(key).toLowerCase()] = value;
  const direct = firstNonEmpty(
    map.documenturi,
    map.fileuri,
    map.documenturl,
    map.fileurl,
    map.downloadurl,
    map.location,
    map.uri,
    map.url
  );
  return typeof direct === "string" ? direct : "";
}

function documentUriFromBody(body, depth = 0) {
  if (typeof body === "string" && /^https?:\/\//i.test(body.trim())) return body.trim();
  const src = body && typeof body === "object" && !Buffer.isBuffer(body) ? body : {};
  const direct = pickUri(src);
  if (direct) return direct;
  if (depth >= 5) return "";
  for (const value of Object.values(src)) {
    if (value && typeof value === "object") {
      const nested = documentUriFromBody(value, depth + 1);
      if (nested) return nested;
    }
  }
  return "";
}

function webhookBody(req) {
  const raw = req.body;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw);
    } catch {
      return { raw: raw.slice(0, 2000) };
    }
  }
  if (Buffer.isBuffer(raw)) return webhookBody({ body: raw.toString("utf8") });
  if (raw && typeof raw === "object") return raw;
  return {};
}

function clipJson(value, max = 4000) {
  try {
    const text = JSON.stringify(value);
    if (text.length <= max) return value;
    return { truncated: true, preview: text.slice(0, max) };
  } catch {
    return { unserializable: true };
  }
}

function withoutBase64(value) {
  if (Array.isArray(value)) return value.map(withoutBase64);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutBase64(item)]));
  }
  if (typeof value === "string" && value.startsWith("data:") && value.includes(";base64,")) {
    const head = value.slice(0, value.indexOf(";base64,"));
    return `${head} · ${Math.round((value.length * 3) / 4096)} kB base64`;
  }
  return value;
}

function auditRequest(request) {
  if (!request || typeof request !== "object") return request;
  return { ...request, body: withoutBase64(request.body) };
}

function webhookTokenState(req, job, body) {
  if (!job?.token) return "ok";
  const got = String(req.get("x-zaakhub-token") || req.query.token || body?.token || "").trim();
  if (!got) return "missing";
  return got === job.token ? "ok" : "mismatch";
}

function publicWebhookUrl(url) {
  return String(url || "")
    .replace(/[?&]token=[^&]*/g, "")
    .replace(/\?$/, "")
    .replace(/&&+/g, "&");
}

function prepareSession(settings) {
  return {
    autoClose: true,
    lockNavigation: Boolean(settings?.lockNavigation),
  };
}

function prepareGenerateRequest(settings, { recipeId, data, webhookUrl, webhookHeaders }) {
  const body = {
    data: data || {},
    session: prepareSession(settings),
  };
  const webhooks = webhookPayload(webhookUrl, webhookHeaders);
  if (webhooks) body.webhooks = webhooks;
  const unit = encodeURIComponent(settings.unitId);
  const path = recipeId
    ? `/api/v1/units/${unit}/recipes/${encodeURIComponent(recipeId)}/generate/prepare`
    : `/api/v1/units/${unit}/generate/prepare`;
  return { method: "POST", path, body };
}

async function prepareGenerate(settings, opts) {
  const request = prepareGenerateRequest(settings, opts);
  return createRequest(settings, request.path, { method: request.method, body: JSON.stringify(request.body) });
}

function generateDocumentRequest(settings, { recipeId, values, data, fileName, mimeType = "application/pdf" }) {
  const params = new URLSearchParams();
  if (fileName) params.set("fileName", fileName);
  if (mimeType) params.set("mimeType", mimeType);
  const query = params.toString();
  const path = `/api/v1/units/${encodeURIComponent(settings.unitId)}/recipes/${encodeURIComponent(recipeId)}/generate${query ? `?${query}` : ""}`;
  const payload = data || values || {};
  return { method: "POST", path, body: { data: payload, values: payload } };
}

async function generateDocument(settings, opts) {
  const request = generateDocumentRequest(settings, opts);
  return createRequest(settings, request.path, { method: request.method, body: JSON.stringify(request.body) });
}

function batchItem({ data, webhookUrl, webhookHeaders }) {
  const item = { data: data || {} };
  const webhooks = webhookPayload(webhookUrl, webhookHeaders);
  if (webhooks) item.webhooks = webhooks;
  return item;
}

function batchItemBytes(item) {
  // The comma that joins the item to the rest of the array counts too.
  return Buffer.byteLength(JSON.stringify(item), "utf8") + 1;
}

// Items of one run carry the same case data, including its images, so a few samples
// tell how many fit in a call. Measuring every item would serialise the run twice.
function batchFit(targets, { maxBytes = BATCH_BYTE_BUDGET } = {}) {
  const list = Array.isArray(targets) ? targets : [];
  if (!list.length) return { itemBytes: 0, maxItems: 0, maxBytes };
  const samples = [...new Set([0, Math.floor((list.length - 1) / 2), list.length - 1])];
  const itemBytes = samples.reduce(
    (max, index) => Math.max(max, batchItemBytes(batchItem({ data: list[index]?.data }))),
    0
  );
  const maxItems = itemBytes >= maxBytes ? 0 : Math.max(1, Math.floor(maxBytes / itemBytes));
  return { itemBytes, maxItems, maxBytes };
}

function isPayloadTooLarge(err) {
  return /\b413\b|too large|payload size|request entity/i.test(String(err?.message || err || ""));
}

function generateBatchAsyncRequest(settings, { recipeId, items, mimeType = "application/pdf" }) {
  const params = new URLSearchParams();
  if (mimeType) params.set("mimeType", mimeType);
  params.set("includeMetadata", "true");
  const query = params.toString();
  const path = `/api/v1/units/${encodeURIComponent(settings.unitId)}/recipes/${encodeURIComponent(recipeId)}/generate/batch/async${query ? `?${query}` : ""}`;
  return { method: "POST", path, body: items || [] };
}

function asMessageList(body) {
  if (Array.isArray(body)) return body;
  if (Array.isArray(body?.results)) return body.results;
  if (Array.isArray(body?.items)) return body.items;
  if (body && typeof body === "object") return [body];
  return [];
}

function normalizeGenerateMessage(row) {
  if (!row || typeof row !== "object") return { success: false, message: "", generateId: "" };
  const generateId = firstNonEmpty(row.generateId, row.GenerateId, row.documentGenerationId);
  const message = firstNonEmpty(row.message, row.Message);
  const flagged = row.success ?? row.Success;
  const success = flagged === true || flagged === "true" || (flagged == null && Boolean(generateId));
  return { success, message, generateId };
}

async function generateBatchAsync(settings, opts) {
  const request = generateBatchAsyncRequest(settings, opts);
  const body = await createRequest(settings, request.path, {
    method: request.method,
    body: JSON.stringify(request.body),
  });
  return asMessageList(body).map(normalizeGenerateMessage);
}

function isBatchUnsupported(err) {
  return /404|not found|405|method not allowed|does not exist/i.test(String(err?.message || err || ""));
}

function isMissingRequiredValue(err) {
  return /value is required/i.test(String(err?.message || err || ""));
}

function resolveCreateUrl(settings, uri) {
  const raw = String(uri || "").trim();
  if (!raw) return "";
  if (/^https?:\/\//i.test(raw)) return raw;
  return `${stripSlash(settings.baseUrl)}${raw.startsWith("/") ? "" : "/"}${raw}`;
}

function summarizeRecipe(recipe) {
  return {
    itemId: recipe.itemId,
    name: recipe.name,
    recipeType: recipe.recipeType || "Word",
    unitId: recipe.unitId,
    contentSourceId: recipe.contentSourceId,
    hideFromUserView: Boolean(recipe.hideFromUserView),
    fields: recipeFields(recipe),
    syncedAt: new Date().toISOString(),
  };
}

function webhookUrlFor(settings, job, origin) {
  const base = stripSlash(origin || settings?.publicBaseUrl || "");
  if (!base || !job?.id) return "";
  const slugPart = settings?.slug ? `${encodeURIComponent(settings.slug)}/` : "";
  const token = job.token ? `?token=${encodeURIComponent(job.token)}` : "";
  return `${base}/api/create/webhook/${slugPart}${encodeURIComponent(job.id)}${token}`;
}

function withAuthDomain(url, settings) {
  const domain = String(settings?.authDomain || "").trim();
  if (!url || !domain) return url || "";
  try {
    const next = new URL(url);
    next.searchParams.set("authDomain", domain);
    return next.toString();
  } catch {
    const sep = String(url).includes("?") ? "&" : "?";
    return `${url}${sep}authDomain=${encodeURIComponent(domain)}`;
  }
}

async function fetchGeneratedFile(settings, url) {
  const resolved = resolveCreateUrl(settings, url);
  if (!resolved) return null;
  const tryFetch = async (withAuth) => {
    const headers = { Accept: "*/*" };
    if (withAuth) {
      try {
        headers.Authorization = `Bearer ${await getToken(settings)}`;
      } catch {
        return null;
      }
    }
    const res = await fetch(resolved, { headers, redirect: "follow" });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length) return null;
    const cd = res.headers.get("content-disposition") || "";
    const match = /filename\*?=(?:UTF-8''|")?([^\";]+)/i.exec(cd);
    const naam = decodeURIComponent((match?.[1] || "").replace(/"/g, "")) || "document";
    return {
      buffer: buf,
      naam,
      mime: (res.headers.get("content-type") || "application/octet-stream").split(";")[0].trim(),
    };
  };
  return (await tryFetch(true)) || (await tryFetch(false));
}

function saveGeneratedFile(file, dataDir) {
  const naam = slugFile(file.naam || "document");
  const stored = `${Date.now()}-${naam}`;
  const dir = path.join(dataDir || config.dataDir, "uploads");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, stored), file.buffer);
  return {
    originalname: file.naam || naam,
    filename: stored,
    size: file.buffer.length,
    mimetype: file.mime || "application/octet-stream",
  };
}

module.exports = {
  createSettings,
  canAuthenticate,
  configured,
  enabled,
  createSummary,
  saveCreateSettings,
  listOrganizations,
  listUnits,
  loadOrganizationCatalog,
  getToken,
  searchRecipes,
  testConnection,
  prepareGenerateRequest,
  prepareGenerate,
  generateDocumentRequest,
  generateDocument,
  generateBatchAsyncRequest,
  generateBatchAsync,
  batchItem,
  batchFit,
  normalizeGenerateMessage,
  isBatchUnsupported,
  isPayloadTooLarge,
  isMissingRequiredValue,
  resolveCreateUrl,
  orgFields,
  parseOrgInput,
  prefillData,
  caseImages,
  auditRequest,
  stakeholders,
  pickStakeholders,
  sameKindTargets,
  prefillEmployee,
  summarizeRecipe,
  recipeFields,
  webhookUrlFor,
  prepareWebhook,
  publicOrigin,
  requestOrigin,
  documentUriFromBody,
  webhookBody,
  clipJson,
  webhookTokenState,
  publicWebhookUrl,
  navigateToUriForJob,
  withAuthDomain,
  fetchGeneratedFile,
  saveGeneratedFile,
};
