// Vrijwilligerspagina. De aanvragen staan op de server; elk apparaat van
// een ingelogde vrijwilliger vraagt ze regelmatig op, zodat iedereen
// dezelfde lijst ziet en een acceptatie overal doorkomt.
const $ = (id) => document.getElementById(id);
const el = {
  pageMessage: $("page-message"),
  signedInAs: $("signed-in-as"),
  signOut: $("sign-out"),
  signinCard: $("signin-card"),
  signinForm: $("signin-form"),
  signinUsername: $("signin-username"),
  signinPassword: $("signin-password"),
  signinError: $("signin-error"),
  signinSubmit: $("signin-submit"),
  volunteerArea: $("volunteer-area"),
  availabilityCard: $("availability-card"),
  availabilityToggle: $("availability-toggle"),
  availabilityValue: $("availability-value"),
  availabilityHint: $("availability-hint"),
  locationChip: $("location-chip"),
  nearbyStatus: $("nearby-status"),
  requestsMap: $("requests-map"),
  requestList: $("tap-request-list"),
  clearRequests: $("clear-tap-requests"),
  alert: $("tap-alert"),
  alertText: $("tap-alert-text"),
  dismissAlert: $("dismiss-tap-alert"),
  readerStatus: $("reader-status"),
  acceptCard: $("accept-card"),
  acceptSummary: $("accept-summary"),
  acceptForm: $("accept-form"),
  acceptName: $("accept-name"),
  acceptGender: $("accept-gender"),
  acceptAge: $("accept-age"),
  acceptClothing: $("accept-clothing"),
  acceptError: $("accept-error"),
  acceptSubmit: $("accept-submit"),
  acceptCancel: $("accept-cancel"),
};
const requestStore = globalThis.LinkedRequestStore;
const geo = globalThis.LinkedGeo;
const requestMap = globalThis.LinkedRequestMap;
const locationMessages = {
  off: "Using the default location near Fontys",
  waiting: "Finding your location…",
  tracking: "Live location on · other volunteers and the person you help can see it",
  denied: "Location blocked. Using the default location near Fontys.",
  unavailable: "Live location is unavailable. Using the default location near Fontys.",
};
const api = globalThis.LinkedWristbandApi.createApi();

const volunteerRoles = new Set(["volunteer", "admin"]);
const requestPollInterval = 3000;
// De lokale NFC-brug (nfc/bridge/bridge.py) draait alleen op de computer
// met de lezer. Op de gehoste site wordt hij niet gezocht.
const bridgeUrl = "http://127.0.0.1:5001";
const bridgeEnabled = ["localhost", "127.0.0.1", "[::1]"].includes(
  globalThis.location?.hostname,
);
const tapPollInterval = 1500;
const readerMessages = {
  starting: "Wristband reader: starting…",
  listening: "Wristband reader: listening for taps.",
  disconnected:
    "Wristband reader: Arduino not connected. Close Serial Monitor if it is open.",
};

const errorMessages = {
  ALREADY_ACCEPTED: "Another volunteer already accepted this request.",
  REQUEST_CANCELLED: "This request was cancelled by the requester.",
  NOT_FOUND: "This request no longer exists.",
  INVALID_CREDENTIALS: "Wrong username or password.",
  TOO_MANY_ATTEMPTS: "Too many attempts. Wait a few minutes and try again.",
  FORBIDDEN: "This account cannot see help requests. Sign in as a volunteer.",
  SERVER_OFFLINE: "Could not reach Linked. Check your internet connection.",
};

// Wat de aanvrager over de vrijwilliger te zien krijgt, en de regels
// daarvoor. Zelfde grenzen als server/help_requests.py (de server beslist).
const detailRules = { nameMax: 40, ageMin: 18, ageMax: 99, clothingMin: 3, clothingMax: 200 };
const detailMessages = {
  name: "Enter your first name (up to 40 characters).",
  gender: "Choose an option for gender, or Prefer not to say.",
  age: "Enter your age as a whole number from 18 to 99.",
  clothing: "Describe what you are wearing (at least 3 characters).",
};
// Volgorde waarin velden in het formulier staan: de eerste fout krijgt focus.
const detailFields = ["name", "gender", "age", "clothing"];
const detailInputs = {
  name: el.acceptName,
  gender: el.acceptGender,
  age: el.acceptAge,
  clothing: el.acceptClothing,
};

let user = null;
let requests = [];
let loaded = false;
let offline = false;
// Aanvragen die deze vrijwilliger al gezien heeft: alleen nieuwe geven een melding.
const seenIds = new Set();
let alertedRequestId = null;
let pollTimer = null;
let refreshing = false;
let lastTapId = null;
let isPollingTaps = false;
let tapTimer = null;
// Wat er nu in de lijst staat. Alleen opnieuw opbouwen als dat verandert,
// anders verliest een toetsenbordgebruiker elke paar seconden de focus.
let renderedList = null;
// Live positie van collega-vrijwilligers (van de server).
let volunteers = [];
// Wat er nu op de kaart staat; los van de lijst, want posities veranderen vaak.
let renderedMap = null;
// Detailregel per aanvraag: de afstand wordt bijgewerkt zonder de lijst
// opnieuw op te bouwen.
const detailsById = new Map();

// Deelt de positie van dit apparaat zolang de vrijwilliger beschikbaar is.
const tracker = globalThis.LinkedDeviceLocation?.createTracker({
  onPosition: sendLocation,
  onState: () => render(),
});

// Eigen positie: live als dat kan, anders de vaste demolocatie.
function myLocation() {
  const live = tracker?.position;
  if (live) {
    return { ...live, label: `You (${user?.username ?? "volunteer"}, live)` };
  }
  return geo.volunteerLocation;
}

async function sendLocation(position) {
  if (!user || !isAvailable()) return;
  await api.updateMyLocation(position);
}

function syncTracking() {
  if (!tracker) return;
  const signedIn = user !== null && volunteerRoles.has(user.role);
  // Geweigerd: niet steeds opnieuw vragen. Pas na herladen weer.
  if (tracker.state === "denied") return;
  if (signedIn && isAvailable()) {
    tracker.start();
  } else if (tracker.state !== "off") {
    const wasSharing = tracker.position !== null;
    tracker.stop();
    // Niet meer beschikbaar: ook niet meer op de kaart van anderen.
    if (wasSharing && signedIn) api.clearMyLocation();
  }
}
// De aanvraag waarvoor het formulier "Hoe herkent men jou?" openstaat.
let accepting = null;
let submittingAccept = false;

function describe(code) {
  return errorMessages[code] ?? "Something went wrong. Try again.";
}

function showPageMessage(text) {
  el.pageMessage.textContent = text ?? "";
  el.pageMessage.hidden = !text;
}

function formatDistance(meters) {
  return meters < 1000
    ? `${Math.round(meters / 10) * 10} m away`
    : `${(meters / 1000).toFixed(1)} km away`;
}

function requestDistance(request, from) {
  return request.location?.source === "device"
    ? geo.distanceMeters(from, request.location)
    : null;
}

function describeRequestLocation(distance) {
  return distance === null ? "Location unavailable" : formatDistance(distance);
}

function formatTime(timestamp) {
  return new Intl.DateTimeFormat(undefined, {
    timeStyle: "short",
  }).format(Date.parse(timestamp));
}

function describeSource(request) {
  const band = request.wristbandLabel ?? request.tagUid;
  const event = request.eventName ? ` at ${request.eventName}` : "";
  if (request.source === "wristband") return `wristband ${band}${event}`;
  if (request.source === "reader") return `wristband ${band}${event} (reader)`;
  return "via the Linked app";
}

function stateText(request, isClosest) {
  if (request.status === "accepted") {
    return request.acceptedByMe
      ? "Accepted by you"
      : `Accepted by ${request.acceptedBy ?? "a volunteer"}`;
  }
  return isClosest ? "Closest" : "Waiting";
}

function isAvailable() {
  return requestStore.getAvailability() === "available";
}

function createRequestItem(request, isClosest) {
  const item = document.createElement("li");
  item.className = "tap-request";
  item.dataset.closest = String(isClosest);
  item.dataset.status = request.status;

  const text = document.createElement("div");
  const title = document.createElement("p");
  title.className = "tap-request-title";
  title.textContent = request.label;
  const state = document.createElement("span");
  state.className = "request-state";
  state.textContent = stateText(request, isClosest);
  title.append(state);
  const details = document.createElement("p");
  const disclosure = document.createElement("details");
  disclosure.className = "request-details";
  const summary = document.createElement("summary");
  const location = document.createElement("p");
  const mapLink = document.createElement("a");
  mapLink.textContent = "Open location on map";
  mapLink.target = "_blank";
  mapLink.rel = "noopener noreferrer";
  const message = document.createElement("p");
  message.className = "request-details-message";
  disclosure.append(summary, location, mapLink, message);
  detailsById.set(request.id, { details, disclosure, summary, location, mapLink, message });
  text.append(title, details, disclosure);
  item.append(text);

  if (request.status === "pending") {
    const button = document.createElement("button");
    button.className = "primary";
    button.type = "button";
    button.textContent = "Accept";
    button.setAttribute("aria-label", `Accept ${request.label}`);
    button.addEventListener("click", () => openAcceptForm(request));
    item.append(button);
  }

  return item;
}

function updateRequestDetails(elements, request) {
  const { details, summary, location, mapLink, message } = elements;
  const live = request.location?.source === "device";
  details.textContent =
    `${describeRequestLocation(request.distanceMeters)}${live ? " · live location" : ""} · ` +
    `${describeSource(request)} · ${formatTime(request.createdAt)}`;
  const label = request.requesterMessage ? "View details · Message available" : "View details";
  if (summary.textContent !== label) summary.textContent = label;

  if (live) {
    const { latitude, longitude, accuracy } = request.location;
    location.textContent = `Live location: ${latitude}, ${longitude}` +
      (Number.isFinite(accuracy) ? ` (accuracy ±${Math.round(accuracy)} m)` : "");
    mapLink.href = `https://www.openstreetmap.org/?mlat=${latitude}&mlon=${longitude}#map=18/${latitude}/${longitude}`;
  } else {
    location.textContent = "Live location has not been shared.";
  }
  mapLink.hidden = !live;
  const note = request.requesterMessage ?? "";
  if (message.textContent !== note) message.textContent = note;
  message.hidden = !note;
}

function openRequestDetails(id) {
  const elements = detailsById.get(id);
  if (!elements) return;
  elements.disclosure.open = true;
  elements.summary.focus();
}

function renderRequests() {
  const available = isAvailable();
  // Nummers volgen de volgorde van binnenkomst (de server geeft oudste eerst).
  const me = myLocation();
  const labelled = requests.map((request, index) => ({
    ...request,
    label: `Request ${index + 1}`,
    distanceMeters: requestDistance(request, me),
  }));
  // Onbeschikbaar: wachtende aanvragen blijven bestaan, maar zijn verborgen.
  const visible = labelled
    .filter((request) => available || request.status === "accepted")
    .sort((a, b) => (a.distanceMeters ?? Infinity) - (b.distanceMeters ?? Infinity));
  const pending = visible.filter((request) => request.status === "pending");
  const closest = pending.find((request) => request.distanceMeters !== null);
  const closestId = closest?.id;
  const ordered = [
    ...visible.filter((request) => request.id === closestId),
    ...visible.filter((request) => request.id !== closestId),
  ];

  const signature = JSON.stringify(
    ordered.map((request) => [
      request.id,
      request.label,
      request.status,
      request.acceptedBy,
      request.id === closestId,
    ]),
  );
  const listChanged = signature !== renderedList;
  if (listChanged) {
    renderedList = signature;
    const openIds = new Set(
      [...detailsById].filter(([, elements]) => elements.disclosure.open).map(([id]) => id),
    );
    detailsById.clear();
    el.requestList.replaceChildren(
      ...ordered.map((request) => createRequestItem(request, request.id === closestId)),
    );
    for (const id of openIds) {
      const elements = detailsById.get(id);
      if (elements) elements.disclosure.open = true;
    }
  }
  for (const request of ordered) {
    updateRequestDetails(detailsById.get(request.id), request);
  }
  el.clearRequests.hidden = user?.role !== "admin" || requests.length === 0;

  let status;
  if (!loaded) {
    status = offline ? "Could not reach Linked. Trying again…" : "Loading requests…";
  } else if (pending.length > 0) {
    status = `${pending.length} waiting.`;
    if (closest) status += ` Closest: ${formatDistance(closest.distanceMeters)}.`;
  } else if (!available) {
    status = "You are unavailable. New requests are not shown.";
  } else if (visible.length > 0) {
    status = "All requests have been accepted.";
  } else {
    status = "No requests right now. New requests appear here automatically.";
  }
  if (loaded && offline) status += " Connection lost, trying again…";
  el.nearbyStatus.textContent = status;

  if (!available || !pending.some((request) => request.id === alertedRequestId)) {
    el.alert.hidden = true;
  }

  // Het formulier hoort bij een wachtende aanvraag. Is die intussen door
  // een ander geaccepteerd of geannuleerd, of ben je onbeschikbaar, dan dicht.
  if (accepting && !submittingAccept) {
    const stillPending = requests.some(
      (request) => request.id === accepting.id && request.status === "pending",
    );
    if (!available || (loaded && !stillPending)) {
      const unavailable = !available;
      closeAcceptForm();
      if (!unavailable) showPageMessage("This request is no longer available.");
    }
  }

  // Andere vrijwilligers; zichzelf staat al als "You" op de kaart.
  const others = volunteers.filter((volunteer) => !volunteer.isMe);
  const mappedRequests = ordered.filter((request) => request.distanceMeters !== null);
  const mapSignature = JSON.stringify([
    signature,
    [me.latitude, me.longitude],
    mappedRequests.map((request) => [
      request.id,
      request.location.latitude,
      request.location.longitude,
    ]),
    others.map((volunteer) => [
      volunteer.name,
      volunteer.location.latitude,
      volunteer.location.longitude,
    ]),
  ]);
  if (mapSignature !== renderedMap) {
    renderedMap = mapSignature;
    requestMap.update(el.requestsMap, me, mappedRequests, openRequestDetails, undefined, others);
  }
}

function render() {
  const signedIn = user !== null && volunteerRoles.has(user.role);
  el.signinCard.hidden = signedIn;
  el.volunteerArea.hidden = !signedIn;
  el.signOut.hidden = user === null;
  el.signedInAs.hidden = user === null;
  el.signedInAs.textContent = user ? `Signed in as ${user.username}` : "";
  el.readerStatus.hidden = !bridgeEnabled;
  syncTracking();
  if (!signedIn) return;

  const available = isAvailable();
  el.availabilityCard.dataset.state = available ? "available" : "unavailable";
  el.availabilityToggle.setAttribute("aria-checked", String(available));
  el.availabilityValue.textContent = available ? "Available" : "Unavailable";
  el.availabilityHint.textContent = available
    ? "New requests appear below."
    : "New requests are paused and not shown.";
  const locationState = tracker?.state ?? "unavailable";
  el.locationChip.dataset.state = locationState;
  el.locationChip.textContent = locationMessages[locationState] ?? locationMessages.off;
  renderRequests();
}

// Melding voor aanvragen die sinds de vorige keer zijn binnengekomen.
function announceNewRequests(previouslyLoaded) {
  const fresh = requests.filter(
    (request) => request.status === "pending" && !seenIds.has(request.id),
  );
  requests.forEach((request) => seenIds.add(request.id));
  if (!previouslyLoaded || fresh.length === 0 || !isAvailable()) return;

  const newest = fresh[fresh.length - 1];
  const distance = requestDistance(newest, myLocation());
  alertedRequestId = newest.id;
  const who =
    newest.source === "app"
      ? "Someone asked for help"
      : `Wristband ${newest.wristbandLabel ?? newest.tagUid} asked for help`;
  el.alertText.textContent =
    distance === null
      ? `${who} just now. Location unavailable. See the request list below.`
      : `${who} just now, ${formatDistance(distance)}. See the map below.`;
  el.alert.hidden = false;
}

async function refresh() {
  if (refreshing || !user) return;
  refreshing = true;
  // Stilstaan geeft geen nieuwe GPS-positie: de laatste opnieuw sturen.
  if (isAvailable()) tracker?.tick();
  const result = await api.listHelpRequests();
  refreshing = false;

  if (result.ok) {
    offline = false;
    const previouslyLoaded = loaded;
    requests = result.requests;
    volunteers = Array.isArray(result.volunteers) ? result.volunteers : [];
    loaded = true;
    announceNewRequests(previouslyLoaded);
  } else if (result.httpStatus === 401 || result.httpStatus === 403) {
    // Sessie verlopen of rol ingetrokken.
    stop();
    closeAcceptForm();
    requestStore.clearProfile();
    user = null;
    if (result.httpStatus === 403) showPageMessage(describe("FORBIDDEN"));
  } else {
    offline = true;
  }
  render();
}

function schedule() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(async () => {
    // Op de achtergrond niet vragen: scheelt batterij en serververzoeken.
    if (document.visibilityState !== "hidden") await refresh();
    if (user) schedule();
  }, requestPollInterval);
}

function stop() {
  clearTimeout(pollTimer);
  clearTimeout(tapTimer);
  pollTimer = null;
  tapTimer = null;
}

async function start() {
  showPageMessage(null);
  render();
  await refresh();
  if (!user) return;
  schedule();
  if (bridgeEnabled) pollTaps();
}

// Accepteren gaat in twee stappen: eerst vertelt de vrijwilliger hoe de
// aanvrager hem of haar herkent, daarna gaat de acceptatie naar de server.
function openAcceptForm(request) {
  if (!isAvailable()) {
    render();
    return;
  }
  accepting = { id: request.id };
  const profile = requestStore.getProfile(user.username);
  el.acceptSummary.textContent =
    `${request.label} · ${describeRequestLocation(request.distanceMeters)}`;
  el.acceptName.value = profile?.name ?? user.username;
  el.acceptGender.value = profile?.gender ?? "";
  el.acceptAge.value = profile?.age ?? "";
  el.acceptClothing.value = profile?.clothing ?? "";
  showAcceptError(null);
  el.acceptSubmit.disabled = false;
  el.acceptCard.hidden = false;
  el.acceptCard.scrollIntoView?.({ block: "start" });
  // Focus op het eerste veld dat nog leeg is.
  const firstEmpty = detailFields.find((field) => !detailInputs[field].value);
  detailInputs[firstEmpty ?? "clothing"].focus();
}

function saveAcceptForm() {
  if (!accepting || !user) return;
  requestStore.saveProfile(user.username, {
    name: el.acceptName.value,
    gender: el.acceptGender.value,
    age: el.acceptAge.value,
    clothing: el.acceptClothing.value,
  });
}

function closeAcceptForm({ restoreFocus = false } = {}) {
  accepting = null;
  submittingAccept = false;
  el.acceptCard.hidden = true;
  showAcceptError(null);
  if (restoreFocus) el.nearbyStatus.focus();
}

function showAcceptError(text, field = null) {
  el.acceptError.textContent = text ?? "";
  el.acceptError.hidden = !text;
  for (const name of detailFields) {
    detailInputs[name].setAttribute("aria-invalid", String(name === field));
  }
  if (field) detailInputs[field].focus();
}

// Eerste fout in het formulier (veldnaam), of null als alles klopt.
function readAcceptForm() {
  const name = el.acceptName.value.replace(/\s+/g, " ").trim();
  const clothing = el.acceptClothing.value.replace(/\s+/g, " ").trim();
  const gender = el.acceptGender.value;
  const ageText = el.acceptAge.value.trim();
  const age = /^\d{1,3}$/.test(ageText) ? Number(ageText) : NaN;
  const details = { name, gender, age, clothing };

  let invalid = null;
  if (name.length < 1 || name.length > detailRules.nameMax) invalid = "name";
  else if (!gender) invalid = "gender";
  else if (!(age >= detailRules.ageMin && age <= detailRules.ageMax)) invalid = "age";
  else if (clothing.length < detailRules.clothingMin || clothing.length > detailRules.clothingMax) {
    invalid = "clothing";
  }
  return { details, invalid };
}

async function submitAccept(event) {
  event.preventDefault();
  if (!accepting || submittingAccept) return;
  if (!isAvailable()) {
    closeAcceptForm();
    render();
    return;
  }

  saveAcceptForm();
  const { details, invalid } = readAcceptForm();
  if (invalid) {
    showAcceptError(detailMessages[invalid], invalid);
    return;
  }

  submittingAccept = true;
  el.acceptSubmit.disabled = true;
  showAcceptError(null);
  const requestId = accepting.id;
  const result = await api.acceptHelpRequest(requestId, details);
  submittingAccept = false;
  // De vrijwilliger kan intussen op Back hebben gedrukt of zijn uitgelogd.
  if (accepting?.id !== requestId) return;

  if (result.ok) {
    closeAcceptForm({ restoreFocus: true });
    showPageMessage(null);
    await refresh();
    return;
  }

  el.acceptSubmit.disabled = false;
  if (result.error === "INVALID_VOLUNTEER_DETAILS" && detailFields.includes(result.field)) {
    showAcceptError(detailMessages[result.field], result.field);
  } else if (["ALREADY_ACCEPTED", "REQUEST_CANCELLED", "NOT_FOUND"].includes(result.error)) {
    // Te laat: formulier dicht, duidelijke melding bovenaan.
    closeAcceptForm({ restoreFocus: true });
    showPageMessage(describe(result.error));
    await refresh();
  } else {
    // Bijvoorbeeld geen verbinding: alles blijft staan, opnieuw proberen kan.
    showAcceptError(describe(result.error));
  }
}

async function clearRequests() {
  const result = await api.clearHelpRequests();
  if (!result.ok) showPageMessage(describe(result.error));
  alertedRequestId = null;
  await refresh();
}

function toggleAvailability() {
  requestStore.setAvailability(isAvailable() ? "unavailable" : "available");
  render();
}

function dismissAlert() {
  el.alert.hidden = true;
  alertedRequestId = null;
  el.nearbyStatus.focus();
}

// Een tik op de lezer van deze vrijwilliger wordt een gedeelde aanvraag.
async function handleTap(tap) {
  const result = await api.createHelpRequest({ tagUid: tap.uid });
  if (!result.ok) showPageMessage(describe(result.error));
}

async function pollTaps() {
  if (isPollingTaps || !user) return;

  isPollingTaps = true;
  try {
    const query = lastTapId === null ? "" : `?after=${lastTapId}`;
    const response = await fetch(`${bridgeUrl}/api/nfc/taps${query}`);
    const result = await response.json();
    el.readerStatus.textContent =
      readerMessages[result.reader] ?? readerMessages.starting;

    // Bij de eerste vraag tellen eerdere tikken niet mee.
    if (lastTapId !== null && result.taps.length > 0) {
      for (const tap of result.taps) await handleTap(tap);
      await refresh();
    }
    lastTapId = result.latest;
  } catch {
    el.readerStatus.textContent =
      "Wristband reader: bridge offline. Start nfc/bridge/bridge.py.";
  } finally {
    isPollingTaps = false;
    if (user) tapTimer = setTimeout(pollTaps, tapPollInterval);
  }
}

async function signIn(event) {
  event.preventDefault();
  el.signinSubmit.disabled = true;
  const result = await api.login(el.signinUsername.value, el.signinPassword.value);
  el.signinSubmit.disabled = false;
  el.signinPassword.value = "";
  if (!result.ok) {
    el.signinError.textContent = describe(result.error);
    el.signinError.hidden = false;
    return;
  }
  el.signinError.hidden = true;
  user = result.user;
  if (!volunteerRoles.has(user.role)) {
    showPageMessage(describe("FORBIDDEN"));
    render();
    return;
  }
  await start();
}

async function signOut() {
  stop();
  // De server wist de positie bij uitloggen; render() hieronder stopt het
  // delen zodra user leeg is.
  closeAcceptForm();
  // Gedeeld apparaat: de volgende vrijwilliger krijgt geen gegevens van deze.
  requestStore.clearProfile();
  await api.logout();
  user = null;
  requests = [];
  volunteers = [];
  loaded = false;
  renderedList = null;
  renderedMap = null;
  seenIds.clear();
  el.alert.hidden = true;
  render();
}

async function checkSession() {
  const result = await api.me();
  if (result.ok) {
    user = result.user;
    if (volunteerRoles.has(user.role)) {
      await start();
      return;
    }
    showPageMessage(describe("FORBIDDEN"));
  } else if (result.httpStatus === 401) {
    requestStore.clearProfile();
  } else {
    showPageMessage(describe(result.error));
  }
  render();
}

globalThis.addEventListener("storage", (event) => {
  if (event.key === requestStore.availabilityKey) render();
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && user) refresh();
});

el.signinForm.addEventListener("submit", signIn);
el.signOut.addEventListener("click", signOut);
el.availabilityToggle.addEventListener("click", toggleAvailability);
el.dismissAlert.addEventListener("click", dismissAlert);
el.acceptForm.addEventListener("submit", submitAccept);
el.acceptForm.addEventListener("input", saveAcceptForm);
el.acceptCancel.addEventListener("click", () => closeAcceptForm({ restoreFocus: true }));
el.clearRequests.addEventListener("click", clearRequests);

globalThis.LinkedVolunteer = Object.freeze({ ready: checkSession() });
