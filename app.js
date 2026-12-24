(() => {
  // 화면에 보이는 앱 버전. 큰 변화는 앞 숫자, 작은 변화는 뒷 숫자를 올린다(2026-11-04 점주 요청).
  // 배포할 때마다 index.html의 ?v= 와 함께 꼭 올릴 것. 점주가 "내 화면이 새 버전인지"를 이 숫자로 확인한다.
  const APP_VERSION = "v2.06";
  const STORAGE_KEY = "pharmacy-schedule-secure-obsolete";
  const SESSION_KEY = "pharmacy-schedule-secure-session-v2";
  const SUPABASE_URL = "https://seqefputbjlxjyvloywk.supabase.co";
  const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_k8EqPOzPYr6itPaOgFYwCA_39-Zi182";
  const SUPABASE_STATE_ID = "shared_schedule";
  const REMOTE_SYNC_INTERVAL_MS = 30000;
  const SHARED_STATE_KEYS = [
    "employees",
    "schedules",
    "staffSchedules",
    "swapRequests",
    "overseasSchedules",
    "holidays",
    "auditLogs",
    "deletedScheduleSeedIds",
    "deletedStaffScheduleSeedIds",
  ];

  const SHIFT_META = {
    "10pm": { label: "10-10", detail: "10시 마감 · 12시간", className: "ten", hours: 12 },
    "8pm": { label: "10-8", detail: "8시 마감 · 10시간", className: "eight", hours: 10 },
    irregular: { label: "비정규", detail: "시간 직접 입력", className: "irregular", hours: 0 },
  };
  const STAFF_SHIFT_META = { label: "직원(10-8:30)", hours: 10.5 };
  const SHIFT_ORDER = ["10pm", "8pm"];
  const STATUS_LABELS = {
    active: "재직중",
    resigned: "퇴사",
  };
  const ROLE_LABELS = {
    admin: "관리자",
    pharmacist: "근무약사",
    staff: "직원",
  };
  const STAFF_TYPE_LABELS = {
    staff1: "직원1",
    staff2: "직원2",
  };
  const HOLIDAY_SOURCES = {
    seed: "기본값",
    manual: "관리자 입력",
    official: "공식 공휴일 자동 반영",
    api: "공공데이터 API",
    import: "가져오기",
  };
  const SEED_MONTH = "2026-06";
  // 같은 날 같은 시간대(10-10 / 10-8 / 직원)에 둘 수 있는 최대 인원. 평소엔 2명이 기본이지만
  // 요일 근무 설정 변경·관리자 수동 배정이 막히지 않도록 4명까지 허용한다(2026-11-04 점주 요청).
  const PATTERN_FILL_MAX_PER_SHIFT = 4;
  // 시급 점검일(매년 같은 월-일). 점주가 2026-10-16에 직접 정해준 값. 직원관리 카드에서 바꾸면 그 값이 우선한다.
  // 여기 없는 사람(황주연·배주성·신규)은 자동 기준(가장 최근 시급 조정일, 없으면 입사일 + 만 N년)을 쓴다.
  // 위 기본 점검일을 정한 날. 이 날 이후에 저장한 시급 조정만 '다음 점검일을 조정일+1년으로 옮기는' 기준이 된다.
  // (그 전 시급 이력은 데이터가 불완전해서 무시한다.)
  const DEFAULT_SALARY_REVIEW_SET_AT = "2026-10-16";
  const OBSERVER_USER = {
    id: "__observer__",
    name: "옵저버",
    role: "observer",
    status: "active",
    mustChangePassword: false,
    viewOnly: true,
  };
  // 옵저버 전용 가짜 급여 통계. 실제 직원 급여를 노출하지 않으려고 그럴듯한 고정 샘플값을 쓴다.
  const OBSERVER_SALARY_STATS = {
    totalCount: 12,
    tenCount: 8,
    eightCount: 4,
    staffCount: 0,
    totalHours: 136,
    weekdayHours: 96,
    weekendHours: 40,
    weekdayPay: 3072000,
    weekendPay: 1480000,
    fixedPay: 0,
    totalPay: 4552000,
  };

  const app = document.querySelector("#app");
  let salaryStatsCache = new Map();
  let monthlyPayCache = new Map();
  let assignmentsCache = new Map();
  let salaryReviewMarkCache = new Map(); // 시급조정 만 N년 표시 날짜(직원별), 저장 때마다 비움
  let lastStoredSnapshot = "";
  let remoteSyncReady = false;
  // 서버에서 '실제 공유 데이터'를 한 번이라도 성공적으로 받아 반영했는지.
  // 이게 true가 되기 전에는 어떤 변경도 서버로 올리지 않는다(부팅 자동생성분이 서버를 덮는 사고 방지).
  let remoteHydrated = false;
  let remoteSyncInFlight = false;
  let remoteRefreshInFlight = false;
  let remoteSyncTimer = null;
  let remotePollTimer = null;
  let remoteSyncStatus = "연결중";
  let remoteSyncErrorShown = false;
  let lastRemoteUpdatedAt = "";
  let lastRemoteVersion = null; // 서버측 낙관적 잠금: 마지막으로 본 서버 version
  let remoteBaseState = null;   // 3-way 병합 기준점: 마지막으로 서버와 맞춘 공유상태(객체)
  let lastRemotePayloadSnapshot = "";
  let pendingRemotePayloadSnapshot = "";
  let pendingAuthPublish = false;
  let secureAuth = null;
  let pendingAccountChanges = [];
  let db = loadDb();
  let session = null;
  let currentTab = "calendar";
  let monthCursor = getInitialMonthCursor();
  let adminSelectedDate = `${monthCursor}-01`;
  let selectedEmployeeId = "";
  let selectedSwapTargetEmployeeId = "";
  let selectedSwapOwnScheduleId = ""; // 교환 폼에서 선택한 '내 근무일'을 기억(상대 바꿔도 유지)
  let toast = "";
  let toastTimer = null;
  let issuedPasswordNotice = "";
  let shouldFocusTodayAfterRender = true;

  // Browser transport for the isolated security test server.
  const SECURE_ENDPOINT = `${SUPABASE_URL}/functions/v1/schedule-secure-api`;
  const WIDGET_REVOKE_ENDPOINT = `${SUPABASE_URL}/functions/v1/schedule-widget-revoke`;
  const COMPAT_LOGIN_ENDPOINT = `${SUPABASE_URL}/functions/v1/schedule-secure-login`;
  const missingMonths = new Set();
  let actionInFlight = false;
  let shareNotice = null;

  function loadDb() {
    return normalizeDb({});
  }

  function normalizeDb(value) {
    const result = { ...value, schemaVersion: 20 };
    for (const key of SHARED_STATE_KEYS) if (!Array.isArray(result[key])) result[key] = [];
    result.meta = { ...(value.meta || {}) };
    result.settings = { ...(value.settings || {}), defaultMonth: getKoreaMonthKey() };
    result.overseasSchedules = normalizeOverseasSchedules(result.overseasSchedules);
    delete result.authAccounts;
    return result;
  }

  function saveDb(nextDb = db, options = {}) {
    clearComputedCaches();
    if (!options.skipRemote && remoteHydrated && getCurrentUser()?.role === "admin") {
      const snapshot = getSharedStateSnapshot(nextDb);
      if (snapshot !== lastRemotePayloadSnapshot) scheduleRemoteScheduleSave(snapshot);
    }
  }

  function cloneEmployeeForSharedState(employee = {}) {
    const { password, passwordUpdatedAt, mustChangePassword, ...fields } = employee;
    return fields;
  }

  function cloneSharedStateCore(source = {}) {
    const result = {};
    for (const key of SHARED_STATE_KEYS) result[key] = Array.isArray(source[key]) ? source[key] : [];
    result.employees = result.employees.map(cloneEmployeeForSharedState);
    return JSON.parse(JSON.stringify(result));
  }

  function hasRemoteSharedState(data) {
    return Boolean(data && SHARED_STATE_KEYS.every((key) => Array.isArray(data[key])));
  }

  function applyRemoteSharedState(shared) {
    db = normalizeDb(JSON.parse(JSON.stringify(shared)));
    if (session?.mustChangePassword) {
      const employee = getCurrentUser();
      if (employee) employee.mustChangePassword = true;
    }
    clearComputedCaches();
  }

  function mergeRemoteIntoLocal(theirsShared) {
    const mine = cloneSharedStateCore(db);
    const base = remoteBaseState || cloneSharedStateCore(theirsShared);
    const theirs = cloneSharedStateCore(theirsShared);
    const next = { ...theirsShared };
    for (const key of SHARED_STATE_KEYS) {
      if (key === "deletedScheduleSeedIds" || key === "deletedStaffScheduleSeedIds") {
        next[key] = uniqueStrings([...mine[key], ...theirs[key]]);
      } else if (key === "auditLogs") {
        const logs = new Map(theirs.auditLogs.map((log) => [log.id, log]));
        for (const log of mine.auditLogs) if (!logs.has(log.id)) logs.set(log.id, log);
        next.auditLogs = [...logs.values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 500);
      } else {
        next[key] = mergeArrayById(base[key], mine[key], theirs[key]);
      }
    }
    applyRemoteSharedState(next);
  }

  // Nothing from the former shared localStorage is used as an authentication
  // source. The browser retains only Supabase session tokens in sessionStorage.
  function syncDbFromStorage() {}
  function handleStorageSync() {}

  function installAuth(token, loginId = secureAuth?.loginId || "") {
    secureAuth = { access_token: token.access_token, refresh_token: token.refresh_token, loginId };
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(secureAuth));
  }

  async function secureEmail(loginId) {
    const bytes = new TextEncoder().encode(loginId.trim().toLowerCase());
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const hex = Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
    return `pharmacy-live-${hex.slice(0, 40)}@example.com`;
  }

  async function authToken(body, grant, loginId) {
    const response = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=${grant}`, {
      method: "POST", headers: { apikey: SUPABASE_PUBLISHABLE_KEY, "Content-Type": "application/json" }, body: JSON.stringify(body), cache: "no-store",
    });
    if (!response.ok) throw new Error("로그인 정보를 확인해주세요.");
    const token = await response.json();
    if (!token.access_token || !token.refresh_token) throw new Error("로그인에 실패했습니다.");
    installAuth(token, loginId);
  }

  async function loginWithExistingPassword(loginId, password) {
    const response = await fetch(COMPAT_LOGIN_ENDPOINT, { method: "POST", headers: { apikey: SUPABASE_PUBLISHABLE_KEY, "Content-Type": "application/json" }, body: JSON.stringify({ loginId, password }), cache: "no-store" });
    if (!response.ok) throw new Error("로그인 정보를 확인해주세요.");
    const token = await response.json();
    if (!token.access_token || !token.refresh_token) throw new Error("로그인에 실패했습니다.");
    installAuth(token, loginId);
  }

  async function secureRequest(body, retried = false, endpoint = SECURE_ENDPOINT) {
    if (!secureAuth?.access_token) throw new Error("로그인이 필요합니다.");
    const response = await fetch(endpoint, {
      method: "POST", headers: { apikey: SUPABASE_PUBLISHABLE_KEY, Authorization: `Bearer ${secureAuth.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body), cache: "no-store",
    });
    if (response.status === 401 && !retried) {
      await authToken({ refresh_token: secureAuth.refresh_token }, "refresh_token");
      return secureRequest(body, true, endpoint);
    }
    const payload = await response.json();
    if (response.status === 409) return { stale: true, ...payload };
    if (!response.ok) {
      if (response.status === 401 || response.status === 403 && body.operation === "read") signOutSecure();
      throw new Error(payload.error || "요청을 처리할 수 없습니다.");
    }
    return payload;
  }

  function signOutSecure() {
    const token = secureAuth?.access_token;
    if (token) fetch(`${SUPABASE_URL}/auth/v1/logout?scope=local`, { method: "POST", headers: { apikey: SUPABASE_PUBLISHABLE_KEY, Authorization: `Bearer ${token}` } }).catch(() => {});
    secureAuth = null;
    session = null;
    sessionStorage.removeItem(SESSION_KEY);
    clearTimeout(remoteSyncTimer);
    clearInterval(remotePollTimer);
    remoteSyncReady = false;
    remoteHydrated = false;
    pendingRemotePayloadSnapshot = "";
    pendingAccountChanges = [];
    shareNotice = null;
    lastRemoteVersion = null;
    lastRemoteUpdatedAt = "";
    lastRemotePayloadSnapshot = "";
    remoteBaseState = null;
    missingMonths.clear();
    db = loadDb();
    clearComputedCaches();
  }

  function settleSecureRow(row) {
    if (!row?.viewer?.id) throw new Error("계정 정보를 확인할 수 없습니다.");
    session = { userId: row.viewer.id, mustChangePassword: Boolean(row.viewer.mustChangePassword) };
    applyRemoteSharedState(row.data);
    lastRemoteVersion = row.version;
    lastRemoteUpdatedAt = row.updated_at || "";
    lastRemotePayloadSnapshot = getSharedStateSnapshot(db);
    remoteBaseState = cloneSharedStateCore(db);
    remoteHydrated = true;
    remoteSyncReady = true;
    remoteSyncStatus = "공유중";
    remoteSyncErrorShown = false;
  }

  async function login(data) {
    const loginId = String(data.loginId || "").trim();
    if (!loginId || !data.password) return;
    try {
      await loginWithExistingPassword(loginId, String(data.password));
      const row = await secureRequest({ operation: "read", month: getKoreaMonthKey() });
      settleSecureRow(row);
      // Remove old plaintext credentials and the old shared data after the
      // verified new login has succeeded, with no use of those values.
      localStorage.removeItem("pharmacy-schedule-mvp-v12");
      sessionStorage.removeItem("pharmacy-schedule-session-v12");
      currentTab = "calendar";
      monthCursor = getKoreaMonthKey();
      adminSelectedDate = getKoreaDateString();
      startRemoteSchedulePolling();
      render();
    } catch (error) {
      signOutSecure();
      app.innerHTML = renderLogin("아이디 또는 비밀번호를 확인해주세요. 퇴사자는 로그인할 수 없습니다.");
    }
  }

  async function initRemoteScheduleSync() {
    try {
      secureAuth = JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null");
      if (!secureAuth?.access_token) return;
      settleSecureRow(await secureRequest({ operation: "read", month: monthCursor }));
      startRemoteSchedulePolling();
      render();
    } catch {
      signOutSecure();
      render();
    }
  }

  async function fetchRemoteScheduleRow(metadataOnly = false) {
    if (!secureAuth) return null;
    return secureRequest({ operation: metadataOnly ? "metadata" : "read", month: monthCursor });
  }

  async function upsertRemoteScheduleRow(payload) {
    if (getCurrentUser()?.role !== "admin") throw new Error("관리자만 저장할 수 있습니다.");
    const result = await secureRequest({ operation: "admin-save", version: lastRemoteVersion, data: payload, accounts: pendingAccountChanges });
    if (result.stale) return { row: null, stale: true };
    pendingAccountChanges = [];
    lastRemoteVersion = result.version;
    return { row: result, stale: false };
  }

  async function requestSecureMonth(month) {
    if (!secureAuth || missingMonths.has(month) || actionInFlight || remoteSyncInFlight || pendingRemotePayloadSnapshot) return;
    missingMonths.add(month);
    try {
      const row = await secureRequest({ operation: "create-month", month });
      if (secureAuth && !pendingRemotePayloadSnapshot && !remoteSyncInFlight) {
        settleSecureRow(row);
        render();
      }
    } catch { missingMonths.delete(month); }
  }

  async function sendSecureAction(action, data) {
    if (actionInFlight) return showToast("이전 요청을 처리하고 있습니다.");
    if (remoteSyncInFlight) return showToast("저장이 완료된 뒤 다시 시도해주세요.");
    if (pendingRemotePayloadSnapshot) await pushRemoteScheduleState();
    if (pendingRemotePayloadSnapshot || !secureAuth) return showToast("공유 저장을 확인해주세요.");
    actionInFlight = true;
    try {
      const row = await secureRequest({ operation: "action", action, input: data });
      if (row.stale) return showToast("다른 변경이 먼저 저장되었습니다. 다시 시도해주세요.");
      settleSecureRow(row);
      showToast(row.message || "저장했습니다.");
    } catch (error) { showToast(error.message); }
    finally { actionInFlight = false; }
  }

  function renderShareControls(employeeId, allCalendar = false) {
    if (getCurrentUser()?.viewOnly) return "";
    const notice = shareNotice?.employeeId === employeeId
      ? `<label class="field"><span>${escapeHtml(shareNotice.label)}</span><input class="input" readonly value="${escapeAttr(shareNotice.url)}" /></label><button class="secondary-button" data-action="copy-share" type="button">주소 복사</button>` : "";
    return `<div class="panel"><h2>개인 구독 주소</h2><div class="button-row"><button class="secondary-button" type="button" data-action="issue-share" data-scope="calendar" data-id="${escapeAttr(employeeId)}">개인 캘린더 주소 발급</button><button class="secondary-button" type="button" data-action="issue-share" data-scope="widget" data-id="${escapeAttr(employeeId)}">위젯 주소 발급</button><button class="secondary-button" type="button" data-action="revoke-widgets" data-id="${escapeAttr(employeeId)}">위젯 연결 모두 끊기</button>${allCalendar ? `<button class="secondary-button" type="button" data-action="issue-share" data-scope="calendar-all" data-id="${escapeAttr(employeeId)}">전체 캘린더 주소 발급</button>` : ""}</div>${notice}<p class="item-meta">발급한 주소는 본인만 보관해 주세요. 폰을 잃어버렸다면 위젯 연결을 모두 끊고 새로 발급하세요.</p></div>`;
  }

  async function issueSecureShare(employeeId, scope) {
    try {
      const result = await secureRequest({ operation: "issue-share", employeeId, scope });
      const url = scope === "widget" ? new URL(`widget.html#token=${result.token}`, location.href).href : result.url;
      shareNotice = { employeeId, url, label: scope === "widget" ? "비밀 위젯 주소" : "비밀 캘린더 주소" };
      render();
    } catch (error) { showToast(error.message); }
  }

  async function revokeWidgets(employeeId) {
    const own = employeeId === getCurrentUser()?.id;
    const owner = own ? "내" : `${getEmployee(employeeId)?.name || "직원"}님의`;
    if (!window.confirm(`${owner} 위젯 연결을 모두 끊을까요? 폰에서 위젯을 다시 쓰려면 주소를 새로 발급해야 합니다. 캘린더 구독은 그대로 유지됩니다.`)) return;
    try {
      const result = await secureRequest({ employeeId }, false, WIDGET_REVOKE_ENDPOINT);
      if (shareNotice?.employeeId === employeeId && shareNotice.label === "비밀 위젯 주소") { shareNotice = null; render(); }
      showToast(result.removed ? `위젯 연결 ${result.removed}개를 끊었습니다.` : "연결된 위젯이 없습니다.");
    } catch (error) { showToast(error.message); }
  }

  function generateTemporaryPassword() {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  async function resetEmployeePassword(id, user) {
    if (user.role !== "admin") return;
    try {
      const result = await secureRequest({ operation: "reset-password", employeeId: id });
      issuedPasswordNotice = `${getEmployee(id)?.name || "직원"} / ${result.temporaryPassword}`;
      showToast("초기 비밀번호를 새로 발급했습니다.");
    } catch (error) { showToast(error.message); }
  }

  async function setupPassword(data, user) {
    const password = String(data.newPassword || "");
    if (password.length < 8 || password !== data.confirmPassword) {
      app.innerHTML = renderPasswordSetup(user, "8자리 이상의 일치하는 비밀번호를 입력해주세요.");
      return;
    }
    try {
      const loginId = secureAuth?.loginId || user.loginId;
      await secureRequest({ operation: "change-password", password });
      // A password change may revoke the previous Auth session. Authenticate
      // with the new password before requesting any private schedule data.
      if (!loginId) { signOutSecure(); app.innerHTML = renderLogin("비밀번호를 설정했습니다. 새 비밀번호로 로그인해주세요."); return; }
      await loginWithExistingPassword(loginId, password);
      settleSecureRow(await secureRequest({ operation: "read", month: monthCursor }));
      currentTab = "calendar";
      showToast("비밀번호가 설정되었습니다.");
    } catch (error) { app.innerHTML = renderPasswordSetup(user, error.message); }
  }


  document.addEventListener("submit", handleSubmit);
  document.addEventListener("click", handleClick);
  document.addEventListener("change", handleChange);
  document.addEventListener("input", event => { if (app.contains(event.target) && event.target.matches("input,textarea")) event.target.dataset.unsavedInput = "true"; });
  window.addEventListener("storage", handleStorageSync);
  window.addEventListener("focus", () => {
    syncDbFromStorage();
    refreshRemoteScheduleState();
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      syncDbFromStorage();
      refreshRemoteScheduleState();
    }
  });

  render();
  initRemoteScheduleSync();




  function clearComputedCaches() {
    salaryStatsCache = new Map();
    monthlyPayCache = new Map();
    assignmentsCache = new Map();
    salaryReviewMarkCache = new Map();
  }

  function uniqueStrings(values) {
    return Array.from(new Set((Array.isArray(values) ? values : []).map((value) => String(value || "").trim()).filter(Boolean)));
  }


  function normalizeOverseasSchedules(value = []) {
    if (!Array.isArray(value)) return [];
    return value
      .filter((item) => item && typeof item === "object")
      .map((item) => {
        const startDate = /^\d{4}-\d{2}-\d{2}$/.test(item.startDate || "") ? item.startDate : "";
        const endDate = /^\d{4}-\d{2}-\d{2}$/.test(item.endDate || "") ? item.endDate : startDate;
        return {
          id: item.id || makeId("overseas"),
          employeeId: item.employeeId || "",
          startDate,
          endDate: endDate && startDate && endDate < startDate ? startDate : endDate,
          memo: String(item.memo || "").trim(),
          createdAt: item.createdAt || nowIso(),
          updatedAt: item.updatedAt || item.createdAt || nowIso(),
        };
      })
      .filter((item) => item.employeeId && item.startDate && item.endDate);
  }







  function getInitialMonthCursor() {
    return getKoreaMonthKey();
  }





  function isRemoteSyncConfigured() {
    return Boolean(SUPABASE_URL && SUPABASE_PUBLISHABLE_KEY && window.fetch);
  }

  function getSupabaseHeaders(extra = {}) {
    return {
      apikey: SUPABASE_PUBLISHABLE_KEY,
      Authorization: `Bearer ${SUPABASE_PUBLISHABLE_KEY}`,
      ...extra,
    };
  }


  // 서버측 낙관적 잠금 저장: "내가 마지막으로 본 version일 때만" 업데이트한다.
  // 그 사이 다른 기기가 먼저 저장해 version이 올라갔으면 0행이 반영되며 stale=true로 알린다.
  // (이렇게 해야 오래된 화면을 가진 기기가 최신 데이터를 옛날로 덮어쓰지 못한다.)

  function scheduleRemoteScheduleSave(snapshot = getSharedStateSnapshot(db)) {
    if (!remoteSyncReady) return;
    // 서버 최신을 받기 전에는 어떤 저장 예약도 하지 않는다(모든 저장 경로의 마지막 안전장치).
    if (!remoteHydrated) return;
    pendingRemotePayloadSnapshot = snapshot;
    clearTimeout(remoteSyncTimer);
    remoteSyncTimer = setTimeout(() => {
      remoteSyncTimer = null;
      pushRemoteScheduleState(false);
    }, 700);
  }

  async function pushRemoteScheduleState(force = false) {
    if (!force && (!remoteSyncReady || remoteSyncInFlight)) return;
    if (!isRemoteSyncConfigured()) return;
    const snapshot = pendingRemotePayloadSnapshot || getSharedStateSnapshot(db);
    remoteSyncInFlight = true;
    remoteSyncStatus = "저장중";
    try {
      let payload = extractSharedState(db);
      let result = await upsertRemoteScheduleRow(payload);
      if (result.stale) {
        // 다른 기기가 먼저 저장함 → 내 변경과 서버 최신을 항목 단위로 '병합'해 둘 다 살린다.
        // (서로 다른 날짜/근무는 모두 보존, 같은 항목 충돌 시 내 것=나중 저장 우선)
        const latest = await fetchRemoteScheduleRow();
        if (latest && hasRemoteSharedState(latest.data)) {
          mergeRemoteIntoLocal(latest.data);
          lastRemoteVersion = typeof latest.version === "number" ? latest.version : lastRemoteVersion;
          lastRemoteUpdatedAt = latest.updated_at || "";
          saveDb(db, { skipRemote: true });
          // 병합 결과를 다시 저장 시도(이번엔 최신 version 기준이라 통과)
          payload = extractSharedState(db);
          result = await upsertRemoteScheduleRow(payload);
          render();
        }
        if (result.stale) {
          // 재시도도 충돌(아주 짧은 사이 또 변경)이면 이번엔 보류하고 다음 저장/폴링에서 재시도
          remoteSyncStatus = "공유확인";
          pendingRemotePayloadSnapshot = getSharedStateSnapshot(db);
          render();
          return;
        }
      }
      const row = result.row;
      lastRemoteUpdatedAt = row?.updated_at || payload.savedAt || nowIso();
      remoteBaseState = cloneSharedStateCore(db); // 방금 서버와 맞춘 상태를 병합 기준점으로 저장
      lastRemotePayloadSnapshot = getSharedStateSnapshot(db);
      pendingRemotePayloadSnapshot = "";
      pendingAuthPublish = false;
      remoteSyncReady = true;
      remoteSyncStatus = "공유중";
      remoteSyncErrorShown = false;
      render();
    } catch (error) {
      remoteSyncStatus = "공유확인";
      console.warn("Supabase schedule save failed", error);
      if (!remoteSyncErrorShown) {
        remoteSyncErrorShown = true;
        showToast("근무표 공유 저장을 확인해주세요.");
      } else {
        render();
      }
    } finally {
      remoteSyncInFlight = false;
    }
  }

  function startRemoteSchedulePolling() {
    clearInterval(remotePollTimer);
    remotePollTimer = setInterval(() => {
      if (!document.hidden) refreshRemoteScheduleState();
    }, REMOTE_SYNC_INTERVAL_MS);
  }

  async function refreshRemoteScheduleState() {
    if (!remoteSyncReady || remoteSyncInFlight || remoteRefreshInFlight || remoteSyncTimer || pendingRemotePayloadSnapshot) return;
    const hasDraft = () => Boolean(app.querySelector("[data-unsaved-input]")) || (app.contains(document.activeElement) && document.activeElement.matches("input, select, textarea"));
    const markDeferred = () => {
      const header = app.querySelector(".topbar");
      if (!header || header.querySelector(".sync-deferred")) return;
      const notice = document.createElement("span");
      notice.className = "sync-deferred item-meta";
      notice.textContent = "다른 기기에서 변경됨, 입력을 마치면 반영됩니다.";
      header.append(notice);
    };
    remoteRefreshInFlight = true;
    const initialVersion = lastRemoteVersion;
    const initialUpdatedAt = lastRemoteUpdatedAt;
    const canApply = () => !remoteSyncInFlight && !remoteSyncTimer && !pendingRemotePayloadSnapshot &&
      lastRemoteVersion === initialVersion && lastRemoteUpdatedAt === initialUpdatedAt;
    try {
      const metadata = await fetchRemoteScheduleRow(true);
      if (!metadata || !canApply()) return;
      if (typeof metadata.version === "number" && metadata.version === initialVersion && metadata.updated_at === initialUpdatedAt) {
        if (remoteSyncStatus !== "공유중") {
          remoteSyncStatus = "공유중";
          remoteSyncErrorShown = false;
          if (!hasDraft()) render();
        }
        return;
      }
      if (hasDraft()) { markDeferred(); return; }
      const row = await fetchRemoteScheduleRow();
      if (!row || !hasRemoteSharedState(row.data) || !canApply()) return;
      const snapshot = getSharedDataSnapshot(row.data);
      if (snapshot === lastRemotePayloadSnapshot && row.updated_at === lastRemoteUpdatedAt) return;
      if (hasDraft()) { markDeferred(); return; }
      applyRemoteSharedState(row.data);
      lastRemoteUpdatedAt = row.updated_at || "";
      lastRemoteVersion = typeof row.version === "number" ? row.version : lastRemoteVersion;
      lastRemotePayloadSnapshot = snapshot;
      saveDb(db, { skipRemote: true });
      remoteBaseState = cloneSharedStateCore(db); // 병합 기준점 갱신
      remoteHydrated = true; // 폴링으로 서버 데이터를 받음 → 저장 허용
      remoteSyncStatus = "공유중";
      remoteSyncErrorShown = false;
      render();
    } catch (error) {
      if (!canApply()) return;
      remoteSyncStatus = "공유확인";
      console.warn("Supabase schedule refresh failed", error);
      if (!hasDraft()) render();
    } finally {
      remoteRefreshInFlight = false;
    }
  }

  function extractSharedState(source = db) {
    return {
      sharedVersion: 1,
      savedAt: nowIso(),
      ...cloneSharedStateCore(source),
    };
  }

  function getSharedStateSnapshot(source = db) {
    return getSharedDataSnapshot(source);
  }

  function getSharedDataSnapshot(data) {
    return JSON.stringify(cloneSharedStateCore(data));
  }


  // 3-way 병합: base(마지막으로 맞춘 공유상태) 기준으로 mine(내 변경)과 theirs(서버 최신)를 합친다.
  // 컬렉션은 id로 항목 단위 병합. 같은 항목을 양쪽이 바꿨으면 mine(나중 저장) 우선.
  // 서로 다른 항목은 둘 다 보존. base에 있었는데 한쪽이 지웠으면 삭제 반영.
  function mergeArrayById(baseArr, mineArr, theirsArr) {
    const base = new Map((baseArr || []).map((x) => [x.id, JSON.stringify(x)]));
    const mine = new Map((mineArr || []).map((x) => [x.id, x]));
    const theirs = new Map((theirsArr || []).map((x) => [x.id, x]));
    const allIds = new Set([...mine.keys(), ...theirs.keys()]);
    const result = [];
    allIds.forEach((id) => {
      const inBase = base.has(id);
      const m = mine.get(id);
      const t = theirs.get(id);
      const mineChanged = m && (!inBase || base.get(id) !== JSON.stringify(m));
      const theirsChanged = t && (!inBase || base.get(id) !== JSON.stringify(t));
      if (m && t) {
        // 양쪽 다 있음: 둘 다 바꿨으면 내 것 우선, 한쪽만 바꿨으면 그쪽, 아무도 안 바꿨으면 아무거나
        result.push(mineChanged ? m : theirsChanged ? t : m);
      } else if (m && !t) {
        // 서버엔 없음: 내가 새로 추가했으면 유지, base에 있었는데 서버가 지운 거면 삭제
        if (!inBase || mineChanged) result.push(m); // 내가 새로 추가/수정 → 유지
        // (inBase && !mineChanged) = 내가 안 건드렸는데 서버가 지움 → 삭제(추가 안 함)
      } else if (!m && t) {
        // 내겐 없음: 서버가 새로 추가했으면 유지, base에 있었는데 내가 지운 거면 삭제
        if (!inBase || theirsChanged) result.push(t);
      }
    });
    return result;
  }

  // 서버 최신(theirs)과 내 변경(mine=현재 db)을 base 기준으로 합쳐 db에 반영한다.







  function mergeDateLists(...lists) {
    return Array.from(
      new Set(
        lists
          .flatMap((list) => (Array.isArray(list) ? list : []))
          .filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date || ""))
      )
    ).sort();
  }


  function holidaySeed(date, name) {
    return {
      id: `holiday-${date}`,
      date,
      name,
      source: "seed",
      externalId: "",
      updatedAt: nowIso(),
    };
  }













  function hasAnyScheduleInMonth(monthKey, targetDb = db) {
    return (
      (targetDb.schedules || []).some((schedule) => schedule.date?.startsWith(monthKey)) ||
      (targetDb.staffSchedules || []).some((schedule) => schedule.date?.startsWith(monthKey))
    );
  }

  function ensureMonthData(monthKey, targetDb = db, shouldSave = true) {
    if (shouldSave && targetDb === db && getCurrentUser()?.role === "admin" && !hasAnyScheduleInMonth(monthKey, db)) requestSecureMonth(monthKey);
    return false;
  }


  function mergeScheduleSeeds(targetDb, seeds, collectionName) {
    const collection = targetDb[collectionName];
    const deletedIds =
      collectionName === "staffSchedules"
        ? new Set(targetDb.deletedStaffScheduleSeedIds || [])
        : new Set(targetDb.deletedScheduleSeedIds || []);
    let changed = false;
    seeds.forEach((seed) => {
      if (!deletedIds.has(seed.id) && !collection.some((item) => item.id === seed.id)) {
        collection.push(seed);
        changed = true;
      }
    });
    return changed;
  }

  function ensureBaseMonthTemplates() { return false; }




  function pickUnique(items, start, count, exclude = []) {
    const selected = [];
    let cursor = start;
    while (selected.length < count && selected.length < items.length) {
      const candidate = items[((cursor % items.length) + items.length) % items.length];
      if (!exclude.includes(candidate.id) && !selected.some((item) => item.id === candidate.id)) {
        selected.push(candidate);
      }
      cursor += 1;
    }
    return selected;
  }

  function render() {
    const user = getCurrentUser();
    if (!user) {
      app.innerHTML = renderLogin();
      return;
    }
    if (!isEmployeeAccessActive(user)) {
      signOutSecure();
      app.innerHTML = renderLogin("퇴사 상태의 계정은 로그인할 수 없습니다.");
      return;
    }
    if (user.mustChangePassword && !user.viewOnly) {
      app.innerHTML = renderPasswordSetup(user);
      return;
    }
    // 퇴사 예정자가 마지막 근무일 이후 달을 보고 있었다면 마지막 달로 되돌린다.
    const viewMonthLimit = getUserViewMonthLimit(user);
    if (viewMonthLimit && monthCursor > viewMonthLimit) {
      monthCursor = viewMonthLimit;
      adminSelectedDate = `${monthCursor}-01`;
    }

    // 옵저버는 근무약사와 동일하게 근무표/근무변경/급여 탭만 허용한다.
    if (user.viewOnly && !["calendar", "swap", "salary"].includes(currentTab)) {
      currentTab = "calendar";
    }
    if ((currentTab === "admin" || currentTab === "employees") && user.role !== "admin") {
      currentTab = "calendar";
    }
    if (currentTab === "leave" && employeeCategory(user) !== "staff1") {
      currentTab = "calendar";
    }
    if (currentTab === "swap" && !["admin", "pharmacist", "staff"].includes(user.role) && !user.viewOnly) {
      currentTab = "calendar";
    }
    const tabs = getTabs(user);
    app.innerHTML = `
      <div class="app-shell">
        <header class="topbar">
          <div class="app-title">
            <strong>근무 관리 <span class="app-version" title="앱 버전">${APP_VERSION}</span></strong>
            <span>${escapeHtml(user.name)}</span>
          </div>
          <div class="top-actions">
            ${renderRemoteSyncBadge()}
            <button class="ghost-button" type="button" data-action="logout">로그아웃</button>
          </div>
        </header>
        <main class="content">${renderActiveTab(user)}</main>
        <nav class="bottom-tabs ${user.role === "admin" ? "has-admin" : ""}" style="grid-template-columns: repeat(${tabs.length}, minmax(0, 1fr));" aria-label="하단 메뉴">
          ${tabs
            .map(
              (tab) => `
                <button class="tab-button ${currentTab === tab.id ? "active" : ""}" type="button" data-tab="${tab.id}" aria-label="${tab.label}${tab.badge ? ` 승인대기 ${tab.badge}건` : ""}${tab.newsCount ? ` 새 소식 ${tab.newsCount}건` : ""}">
                  ${tab.icon}
                  ${tab.badge ? `<span class="tab-badge" title="승인대기 ${tab.badge}건">${tab.badge > 99 ? "99+" : tab.badge}</span>` : ""}
                  ${tab.newsCount ? `<span class="tab-badge tab-news-badge" title="새 소식 ${tab.newsCount}건">새 ${tab.newsCount > 99 ? "99+" : tab.newsCount}</span>` : ""}
                  <span>${tab.label}</span>
                </button>
              `,
            )
            .join("")}
        </nav>
      </div>
      ${toast ? `<div class="toast" role="status">${escapeHtml(toast)}</div>` : ""}
    `;
    focusTodayAfterCalendarRender();
  }

  function renderRemoteSyncBadge() {
    if (!isRemoteSyncConfigured()) return "";
    const tone = remoteSyncStatus === "공유중" ? "online" : remoteSyncStatus === "저장중" || remoteSyncStatus === "공유연결중" ? "pending" : "offline";
    return `<span class="sync-pill ${tone}">${escapeHtml(remoteSyncStatus)}</span>`;
  }

  function renderLogin(error = "") {
    return `
      <section class="login-page">
        <div class="login-panel">
          <h1 class="login-title">근무 관리 <span class="app-version" title="앱 버전">${APP_VERSION}</span></h1>
          <p class="login-subtitle">본인 근무와 급여를 안전하게 확인하기 위해 아이디와 비밀번호로 로그인합니다.</p>
          ${error ? `<div class="notice" role="alert">${escapeHtml(error)}</div>` : ""}
          <form class="field-stack" data-form="login">
            <label class="field">
              <span>아이디</span>
              <input class="input" name="loginId" autocomplete="username" required />
            </label>
            <label class="field">
              <span>비밀번호</span>
              <input class="input" name="password" type="password" autocomplete="current-password" required />
            </label>
            <button class="primary-button" type="submit">로그인</button>
          </form>
        </div>
      </section>
    `;
  }

  function renderPasswordSetup(user, error = "") {
    return `
      <section class="login-page">
        <div class="login-panel">
          <h1 class="login-title">비밀번호 설정</h1>
          <p class="login-subtitle">${escapeHtml(user.name)}님, 첫 로그인 또는 초기화 후에는 새 비밀번호를 먼저 설정해야 합니다.</p>
          ${error ? `<div class="notice" role="alert">${escapeHtml(error)}</div>` : ""}
          <form class="field-stack" data-form="password-setup">
            <label class="field">
              <span>새 비밀번호</span>
              <input class="input" name="newPassword" type="password" minlength="8" autocomplete="new-password" required />
            </label>
            <label class="field">
              <span>새 비밀번호 확인</span>
              <input class="input" name="confirmPassword" type="password" minlength="8" autocomplete="new-password" required />
            </label>
            <button class="primary-button" type="submit">비밀번호 설정</button>
            <button class="ghost-button" type="button" data-action="logout">로그아웃</button>
          </form>
          <div class="notice" style="margin-top: 14px;">임시 비밀번호는 계속 사용할 수 없습니다.</div>
        </div>
      </section>
    `;
  }

  function renderActiveTab(user) {
    if (currentTab === "swap") return renderSwap(user);
    if (currentTab === "salary") return renderSalary(user);
    if (currentTab === "leave") return renderLeave(user);
    if (currentTab === "employees") return renderEmployeeManagement(user);
    if (currentTab === "admin") return renderAdmin(user);
    return renderCalendar(user);
  }

  // 관리자 알림 '마지막 확인 시각'은 운영 데이터를 건드리지 않도록 브라우저(localStorage)에만 보관한다.
  const ADMIN_SEEN_KEY = "pharmacy-schedule-admin-seen-v1";
  function getAdminLastSeenAt() {
    try {
      return localStorage.getItem(ADMIN_SEEN_KEY) || "";
    } catch {
      return "";
    }
  }
  function markAdminChangesSeen() {
    try {
      localStorage.setItem(ADMIN_SEEN_KEY, nowIso());
    } catch {
      // 저장 실패는 무시(알림이 안 사라질 뿐, 데이터엔 영향 없음)
    }
  }

  // 빨간 배지는 실제로 나에게 승인 요청이 들어온 건수다.
  function getPendingRequestCountForUser(user) {
    if (!user || user.viewOnly) return 0;
    return db.swapRequests.filter((request) => request.targetId === user.id && request.status === "pending" && !isRequestScheduleDeleted(request) && !isExpiredPendingWorkRequest(request)).length;
  }

  function getAdminNewsCount(user) {
    if (user?.role !== "admin") return 0;
    const seenAt = getAdminLastSeenAt();
    return getAdminVisibleRequests().filter((request) => {
      if (request.targetId === user.id && request.status === "pending" && !isExpiredPendingWorkRequest(request)) return false;
      const recent = getRequestRecentTime(request);
      return recent && (!seenAt || recent > seenAt);
    }).length;
  }

  function getTabs(user) {
    if (user?.viewOnly) {
      // 옵저버는 근무약사와 동일한 탭 구성(근무표/근무변경/내 급여)을 본다.
      return [
        { id: "calendar", label: "근무표", icon: iconCalendar() },
        { id: "swap", label: "근무 변경", icon: iconSwap() },
        { id: "salary", label: "내 급여", icon: iconWallet() },
      ];
    }
    const pendingCount = getPendingRequestCountForUser(user);
    const tabs = [
      { id: "calendar", label: "근무표", icon: iconCalendar() },
      { id: "salary", label: user.role === "admin" ? "급여관리" : "내 급여", icon: iconWallet() },
    ];
    if (["admin", "pharmacist", "staff"].includes(user.role)) {
      tabs.splice(1, 0, { id: "swap", label: user.role === "admin" ? "근무 변경 관리" : "근무 변경", icon: iconSwap(), badge: pendingCount, newsCount: getAdminNewsCount(user) });
    }
    if (employeeCategory(user) === "staff1") {
      tabs.push({ id: "leave", label: "연차관리", icon: iconCalendar() });
    }
    if (user.role === "admin") {
      tabs.push({ id: "employees", label: "직원관리", icon: iconSettings() });
      tabs.push({ id: "admin", label: "관리자", icon: iconSettings() });
    }
    return tabs;
  }

  function renderCalendar(user) {
    const [year, month] = monthCursor.split("-").map(Number);
    const days = getDaysInMonth(year, month);
    const firstWeekday = getWeekday(year, month, 1);
    const blanks = Array.from({ length: firstWeekday }, () => `<div class="day-cell blank" aria-hidden="true"></div>`);
    const cells = [];
    for (let day = 1; day <= days; day += 1) {
      cells.push(renderDayCell(user, year, month, day));
    }
    return `
      <section>
        <div class="calendar-sticky-head">
          <div class="page-head">
            <div>
              <h1>월별 근무표</h1>
            </div>
          </div>
          ${renderMonthbar({ showToday: true })}
          ${user.role === "admin" && !hasAnyScheduleInMonth(monthCursor, db) ? `<button class="primary-button" data-action="create-month" type="button">이 달 근무표 만들기</button>` : ""}
          <div class="weekdays" aria-hidden="true">
            <div class="weekday sun">일</div>
            <div class="weekday">월</div>
            <div class="weekday">화</div>
            <div class="weekday">수</div>
            <div class="weekday">목</div>
            <div class="weekday">금</div>
            <div class="weekday sat">토</div>
          </div>
        </div>
        <div class="calendar-grid">
          ${blanks.join("")}
          ${cells.join("")}
        </div>
        <p class="calendar-legend"><sup class="changed-star">*</sup> 표시는 기본 근무와 달라진(교환·넘기기·대체·수정) 근무입니다.</p>
        ${canSeeSalaryReviewMark(user) ? `<p class="calendar-legend"><span class="salary-review-mark">💰시급</span> 표시는 매년 시급 점검일(직원관리에서 정함)의 근무입니다(그날 근무가 없으면 그 다음 근무). 시급을 새로 적용하면 그 적용일부터 1년 뒤로 옮겨집니다. 마스터에게만 보입니다.</p>` : ""}
      </section>
    `;
  }

  function renderDayCell(user, year, month, day) {
    const date = toDateString(year, month, day);
    const weekday = getWeekday(year, month, day);
    const holiday = getHoliday(date);
    const isToday = date === getKoreaDateString();
    const hasPendingSwap = hasPendingSwapOnDate(date);
    const color = holiday || weekday === 0 ? "red" : weekday === 6 ? "blue" : "";
    const dateTone = holiday || weekday === 0 ? "red-line" : weekday === 6 ? "blue-line" : "";
    // 퇴사 예정자 본인 화면: 마지막 근무일 다음 날부터는 근무표를 비워 보여준다.
    if (isDateHiddenForUser(user, date)) {
      return `
      <article class="day-cell ${dateTone} ${isToday ? "today" : ""} after-resignation" data-date="${date}" aria-label="${month}월 ${day}일 (마지막 근무일 이후)">
        <div class="day-top">
          <span class="day-number ${color}">${day}</span>
        </div>
        <div class="day-content"><div class="after-resignation-note">마지막 근무일 이후</div></div>
      </article>
    `;
    }
    const schedules = getSchedulesByDate(date).filter((schedule) => shouldShowRxScheduleOnCalendar(user, schedule));
    const hasIrregular = schedules.some((schedule) => schedule.shiftType === "irregular");
    return `
      <article class="day-cell ${dateTone} ${isToday ? "today" : ""} ${hasPendingSwap ? "pending-swap-day" : ""}" data-date="${date}" aria-label="${month}월 ${day}일">
        <div class="day-top">
          <span class="day-number ${color}">${day}</span>
          <span class="day-flags">
            ${holiday ? `<span class="holiday-name" title="${escapeHtml(holiday.name)}">${escapeHtml(displayHolidayName(holiday.name))}</span>` : ""}
            ${hasPendingSwap ? `<span class="pending-swap-flag">교체대기</span>` : ""}
          </span>
        </div>
        <div class="day-content ${hasIrregular ? "has-irregular" : ""}">
          ${SHIFT_ORDER.map((shiftType) => renderShiftBlock(user, schedules, shiftType, date)).join("")}
          ${renderIrregularBlock(user, schedules)}
          ${renderStaffBlock(user, date)}
        </div>
      </article>
    `;
  }

  function renderShiftBlock(user, schedules, shiftType, date) {
    const shiftSchedules = schedules.filter((schedule) => schedule.shiftType === shiftType);
    const meta = SHIFT_META[shiftType];
    const label = shiftLabelForDate(shiftType, date);
    const noonOpen = isNoonOpenDay(date);
    return `
      <div class="shift-block schedule-section shift-section ${meta.className}">
        <span class="shift-label ${meta.className}${noonOpen ? " noon-open" : ""}" title="${noonOpen ? "12시 오픈일" : meta.detail}">${label}</span>
        ${shiftSchedules.map((schedule) => renderPersonRow(user, schedule)).join("")}
      </div>
    `;
  }

  function renderIrregularBlock(user, schedules) {
    // schedules는 이미 shouldShowRxScheduleOnCalendar로 걸러져 있다(관리자 전부, 당사자는 본인 것만).
    const shiftSchedules = schedules.filter((schedule) => schedule.shiftType === "irregular");
    if (!shiftSchedules.length) return "";
    const meta = SHIFT_META.irregular;
    return `
      <div class="shift-block schedule-section shift-section irregular-block">
        <span class="shift-label ${meta.className}" title="${meta.detail}">${meta.label}</span>
        ${shiftSchedules.map((schedule) => renderPersonRow(user, schedule)).join("")}
      </div>
    `;
  }

  function renderPersonRow(user, schedule) {
    const employee = getEmployee(schedule.pharmacistId);
    const isMine = schedule.pharmacistId === user.id;
    const pendingSwap = getPendingSwapForSchedule(`rx:${schedule.id}`);
    const pendingForMe = pendingSwap && pendingSwap.targetId === user.id;
    const name = employee ? employee.name : "알 수 없음";
    const statusMark = employee && employee.status === "resigned" ? " (퇴사)" : "";
    const changedMark = isChangedSchedule(schedule, "rx") ? renderChangedScheduleMark() : "";
    const salaryMark = renderSalaryReviewMark(user, employee, schedule.date);
    // 주말 시급 예외 표시: 관리자와 당사자에게만
    const weekendPayMark =
      schedule.payAsWeekend && (canSeeAdminPrivateSchedule(user) || isMine) ? `<span class="weekend-pay-mark" title="주말 시급으로 계산되는 근무">주말급</span>` : "";
    const timeLabel = schedule.pharmacistId === "emp-bae" ? SHIFT_META[schedule.shiftType]?.label : getScheduleTimeLabel(schedule);
    const timeMark =
      schedule.pharmacistId !== "emp-bae" && timeLabel !== SHIFT_META[schedule.shiftType]?.label
        ? `<span class="person-time">${escapeHtml(timeLabel)}</span>`
        : "";
    return `<div class="person-row ${isMine ? "mine" : ""} ${pendingSwap ? "pending-swap-person" : ""} ${pendingForMe ? "needs-my-approval" : ""}">
      <span class="person-name">${escapeHtml(name)}${changedMark}${statusMark}${salaryMark}${weekendPayMark}</span>${timeMark}${pendingSwap ? `<span class="swap-badge">${pendingForMe ? "승인필요" : "교체대기"}</span>` : ""}
    </div>`;
  }

  function renderStaffBlock(user, date) {
    const schedules = getStaffSchedulesByDate(date).filter((schedule) => shouldShowStaffScheduleOnCalendar(user, schedule));
    if (!schedules.length) return "";
    return `
      <div class="shift-block schedule-section staff-block">
        <span class="shift-label staff">직원</span>
        ${schedules.map((schedule) => renderStaffRow(user, schedule)).join("")}
      </div>
    `;
  }

  function renderStaffRow(user, schedule) {
    const employee = getEmployee(schedule.staffId);
    const isMine = schedule.staffId === user.id;
    const pendingSwap = getPendingSwapForSchedule(`staff:${schedule.id}`);
    const pendingForMe = pendingSwap && pendingSwap.targetId === user.id;
    const name = employee ? employee.name : "알 수 없음";
    const statusMark = employee && employee.status === "resigned" ? " (퇴사)" : "";
    const changedMark = isChangedSchedule(schedule, "staff") ? renderChangedScheduleMark() : "";
    const salaryMark = renderSalaryReviewMark(user, employee, schedule.date);
    return `<div class="person-row staff-person ${isMine ? "mine" : ""} ${pendingSwap ? "pending-swap-person" : ""} ${pendingForMe ? "needs-my-approval" : ""}">
      <span class="person-name">${escapeHtml(name)}${changedMark}${statusMark}${salaryMark}</span>${pendingSwap ? `<span class="swap-badge">${pendingForMe ? "승인필요" : "교체대기"}</span>` : ""}
    </div>`;
  }

  function renderChangedScheduleMark() {
    return `<sup class="changed-star" title="변경된 근무">*</sup>`;
  }

  // ===== 시급 조정 만 N년 표시(마스터 전용) =====
  // 기준일: 가장 최근 시급 조정 적용일(조정 기록이 없으면 입사일).
  // 기준일로부터 만 1년, 2년… 되는 날의 '그 사람 근무'에 표시한다. 그날 근무가 없으면 그 다음 근무에 표시.
  // 날짜에 붙는 표시라서 달력을 미리 넘겨 봐도 보인다. 새 시급 조정을 저장하면 기준일이 바뀌어 표시 위치도 바뀐다.
  function canSeeSalaryReviewMark(user) {
    return Boolean(user) && user.id === "emp-bae" && !user.viewOnly;
  }

  function getSalaryReviewBaseDate(employee) {
    const changes = normalizeSalaryChanges(employee).filter((change) => /^\d{4}-\d{2}-\d{2}$/.test(change.effectiveDate) && change.effectiveDate !== "0000-00-00");
    const latest = changes.length ? changes[changes.length - 1].effectiveDate : "";
    const base = latest || getEmployeeHireDate(employee);
    return /^\d{4}-\d{2}-\d{2}$/.test(base || "") ? base : "";
  }

  // 날짜에 N년을 더한다(2월 29일처럼 그 해에 없는 날이면 그 달 마지막 날로).
  function addYearsToDate(dateString, years) {
    const [year, month, day] = dateString.split("-").map(Number);
    const targetYear = year + years;
    return toDateString(targetYear, month, Math.min(day, getDaysInMonth(targetYear, month)));
  }

  // 기준일부터 오늘까지 만으로 몇 년이 지났는지(생일 계산과 같은 방식). 1년 미만이면 0.
  function getFullYearsSince(startDate, today = getKoreaDateString()) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate || "")) return 0;
    const [sy, sm, sd] = startDate.split("-").map(Number);
    const [ty, tm, td] = today.split("-").map(Number);
    let years = ty - sy;
    if (tm < sm || (tm === sm && td < sd)) years -= 1;
    return Math.max(0, years);
  }

  // 점주가 정한 '매년 시급 점검일'(MM-DD). 직원 정보에 저장된 값 → 코드 기본값 순서. 없으면 "".
  function getSalaryReviewMonthDay(employee) {
    const saved = String(employee?.salaryReviewMonthDay || "");
    if (/^\d{2}-\d{2}$/.test(saved)) return saved;
    return db.salaryReviewDefaults?.[employee?.id] || "";
  }

  // 점검일을 정한 날짜. 이 날 이후에 저장한 시급 조정만 점검일을 옮기는 기준으로 삼는다.
  function getSalaryReviewSetAt(employee) {
    const saved = String(employee?.salaryReviewMonthDaySetAt || "");
    if (/^\d{4}-\d{2}-\d{2}$/.test(saved) && /^\d{2}-\d{2}$/.test(String(employee?.salaryReviewMonthDay || ""))) return saved;
    return DEFAULT_SALARY_REVIEW_SET_AT;
  }

  // 특정 연도의 점검일(해당 연도에 없는 날이면 그 달 마지막 날로)
  function salaryReviewDateInYear(monthDay, year) {
    const [month, day] = monthDay.split("-").map(Number);
    if (!month || !day) return "";
    return toDateString(year, month, Math.min(day, getDaysInMonth(year, month)));
  }

  function getEmployeeWorkDatesSorted(employee) {
    return Array.from(
      new Set(
        db.schedules
          .filter((schedule) => schedule.pharmacistId === employee.id)
          .map((schedule) => schedule.date)
          .concat(db.staffSchedules.filter((schedule) => schedule.staffId === employee.id).map((schedule) => schedule.date)),
      ),
    ).sort();
  }

  // 이 사람의 표시 날짜 목록: Map(근무 날짜 → { reviewDate, years }). 근무표 전체를 훑으므로 저장 전까지 캐시한다.
  //  - 점검일(MM-DD)이 정해진 사람: 매년 그 날짜(첫 근무 이후)마다. years는 입사 기준 몇 년째인지(참고용).
  //  - 안 정해진 사람: 자동 기준(최근 시급 조정일, 없으면 입사일)에서 만 1년, 2년…
  //  - 표시는 그날 근무, 없으면 그 다음 근무에 붙인다.
  const EMPTY_SALARY_REVIEW_MARKS = new Map();
  function getSalaryReviewMarkDates(employee) {
    if (!employee || employee.status !== "active") return EMPTY_SALARY_REVIEW_MARKS;
    if (salaryReviewMarkCache.has(employee.id)) return salaryReviewMarkCache.get(employee.id);
    const marks = new Map();
    const workDates = getEmployeeWorkDatesSorted(employee);
    const firstWorkDate = workDates[0] || "";
    const lastWorkDate = workDates[workDates.length - 1] || "";
    const reviewDates = [];
    const monthDay = getSalaryReviewMonthDay(employee);
    if (monthDay && firstWorkDate) {
      const hireDate = getEmployeeHireDate(employee) || firstWorkDate;
      // 점검일을 정한 뒤에 저장한 시급 조정들(적용 시작일 순). 조정이 있으면 그 뒤 점검일은 '조정일 + N년'으로 바뀐다.
      const setAt = getSalaryReviewSetAt(employee);
      const adjustments = normalizeSalaryChanges(employee)
        .map((change) => change.effectiveDate)
        .filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date) && date !== "0000-00-00" && date > setAt)
        .sort();
      const firstAdjustment = adjustments[0] || "";
      const startYear = Number(firstWorkDate.slice(0, 4));
      const endYear = Number(lastWorkDate.slice(0, 4));
      for (let year = startYear; year <= endYear; year += 1) {
        const reviewDate = salaryReviewDateInYear(monthDay, year);
        if (!reviewDate || reviewDate <= hireDate || reviewDate < firstWorkDate) continue;
        if (firstAdjustment && reviewDate >= firstAdjustment) break; // 조정 이후는 조정일 기준으로
        reviewDates.push({ reviewDate, years: getFullYearsSince(hireDate, reviewDate) });
      }
      adjustments.forEach((adjustmentDate, index) => {
        const nextAdjustment = adjustments[index + 1] || "";
        for (let years = 1; years <= 50; years += 1) {
          const reviewDate = addYearsToDate(adjustmentDate, years);
          if (reviewDate > lastWorkDate) break;
          if (nextAdjustment && reviewDate >= nextAdjustment) break; // 그 사이 또 조정했으면 거기서 다시 시작
          reviewDates.push({ reviewDate, years: getFullYearsSince(hireDate, reviewDate), fromAdjustment: adjustmentDate });
        }
      });
    } else if (!monthDay) {
      const baseDate = getSalaryReviewBaseDate(employee);
      if (baseDate && lastWorkDate) {
        for (let years = 1; years <= 50; years += 1) {
          const reviewDate = addYearsToDate(baseDate, years);
          if (reviewDate > lastWorkDate) break;
          reviewDates.push({ reviewDate, years });
        }
      }
    }
    reviewDates.forEach(({ reviewDate, years, fromAdjustment }) => {
      const markDate = workDates.find((date) => date >= reviewDate); // 그날 근무, 없으면 그 다음 근무
      if (markDate && !marks.has(markDate)) marks.set(markDate, { reviewDate, years, fromAdjustment: fromAdjustment || "" });
    });
    salaryReviewMarkCache.set(employee.id, marks);
    return marks;
  }

  function renderSalaryReviewMark(user, employee, date) {
    if (!canSeeSalaryReviewMark(user) || !employee || !date) return "";
    const mark = getSalaryReviewMarkDates(employee).get(date);
    if (!mark) return "";
    const monthDay = getSalaryReviewMonthDay(employee);
    const title = mark.fromAdjustment
      ? `시급 점검일 ${formatFullDate(mark.reviewDate)} (${formatFullDate(mark.fromAdjustment)} 시급 조정 후 1년 단위)`
      : monthDay
        ? `시급 점검일 ${formatFullDate(mark.reviewDate)} (매년 ${Number(monthDay.slice(0, 2))}월 ${Number(monthDay.slice(3))}일)${mark.years ? ` · 입사 ${mark.years}년` : ""}`
        : `시급 조정(없으면 입사) 후 만 ${mark.years}년 (${formatFullDate(mark.reviewDate)})`;
    return `<span class="salary-review-mark" title="${escapeAttr(title)}">💰시급</span>`;
  }

  // 직원관리 카드용 안내 문구. 점검일이 정해진 사람과 자동 기준인 사람을 구분한다.
  function getSalaryReviewStatusText(employee) {
    if (!employee || employee.status !== "active") return "";
    const today = getKoreaDateString();
    const marks = Array.from(getSalaryReviewMarkDates(employee).entries()).sort(([a], [b]) => a.localeCompare(b));
    const upcoming = marks.find(([markDate, mark]) => mark.reviewDate >= today || markDate >= today);
    const monthDay = getSalaryReviewMonthDay(employee);
    if (monthDay) {
      const label = `매년 ${Number(monthDay.slice(0, 2))}월 ${Number(monthDay.slice(3))}일`;
      if (!upcoming) return `💰 시급 점검일 ${label}`;
      const [markDate, mark] = upcoming;
      const basis = mark.fromAdjustment ? `${formatFullDate(mark.fromAdjustment)} 시급 조정 기준` : label;
      return `💰 시급 점검일 ${basis} · 다음 ${formatFullDate(mark.reviewDate)}${markDate !== mark.reviewDate ? ` (표시: ${formatFullDate(markDate)} 근무)` : ""}`;
    }
    const baseDate = getSalaryReviewBaseDate(employee);
    if (!baseDate) return "";
    if (!upcoming) return `💰 시급 기준 ${formatFullDate(baseDate)} (점검일 미지정: 자동 기준)`;
    const [markDate, mark] = upcoming;
    return `💰 시급 기준 ${formatFullDate(baseDate)} · 만 ${mark.years}년 ${formatFullDate(mark.reviewDate)}${markDate !== mark.reviewDate ? ` (표시: ${formatFullDate(markDate)} 근무)` : ""} · 점검일 미지정(자동 기준)`;
  }

  function monthDayOptions(selectedMonth, selectedDay) {
    const months = Array.from({ length: 12 }, (_, index) => index + 1)
      .map((month) => `<option value="${month}" ${month === selectedMonth ? "selected" : ""}>${month}월</option>`)
      .join("");
    const days = Array.from({ length: 31 }, (_, index) => index + 1)
      .map((day) => `<option value="${day}" ${day === selectedDay ? "selected" : ""}>${day}일</option>`)
      .join("");
    return {
      months: `<option value="" ${selectedMonth ? "" : "selected"}>자동</option>${months}`,
      days: `<option value="" ${selectedDay ? "" : "selected"}>-</option>${days}`,
    };
  }

  // 별표 판정: 직원관리에 세팅된 요일별 근무(workPatterns)가 유일한 기준이다.
  // - 기준 근무와 요일/시간이 다르면 별표
  // - 직원관리에 기본 근무가 없는 사람(관리자 배주성 등)은 근무에 들어가면 항상 별표
  // - 약사·직원 구분 없이 동일 적용, 오늘 이후 일정만 표시
  function isChangedSchedule(schedule, type) {
    if (!schedule || !schedule.date) return false;
    if (schedule.date < getKoreaDateString()) return false; // 지난 일정 제외
    const ownerId = type === "staff" ? schedule.staffId : schedule.pharmacistId;
    const employee = getEmployee(ownerId);
    if (!employee) return false;
    const patterns = Array.isArray(employee.workPatterns) ? employee.workPatterns : [];
    if (!patterns.length) return true; // 기본 근무 미등록 → 항상 별표
    const [year, month, day] = schedule.date.split("-").map(Number);
    if (!year || !month || !day) return false;
    const weekday = getWeekday(year, month, day);
    const pattern = patterns.find((item) => item.weekday === weekday);
    if (!pattern) return true; // 기본 근무 요일이 아닌 날 근무 → 별표
    // staff는 fallback을 "staff"로 줘야 기본시간(10-8:30)으로 정확히 비교된다.
    const actual = getScheduleTimeRange(schedule, type === "staff" ? "staff" : schedule.shiftType);
    return actual.start !== pattern.startHour || actual.end !== pattern.endHour; // 시간 다름 → 별표
  }

  // 사진 기준으로 세팅된 달(2026-05~07)의 시드(최초 배정) 베이스라인. 한 번 만들어 캐시한다.
  const seedRxBaselineCache = new Map();
  const seedStaffBaselineCache = new Map();

  // 사진 기준 시드(최초 배정)와 현재 배정이 다르면 변경으로 본다. 시드달(2026-05~07)이 아니면 false.

  function isManuallyChangedSchedule(schedule, type) {
    if (!schedule.changedAt) return false;
    const original = schedule.changeOriginal;
    if (!original || typeof original !== "object") return true;
    const current = type === "staff" ? snapshotStaffSchedule(schedule) : snapshotRxSchedule(schedule);
    return JSON.stringify(original) !== JSON.stringify(current);
  }

  function hasApprovedChangeForSchedule(schedule, type) {
    const ref = `${type === "staff" ? "staff" : "rx"}:${schedule.id}`;
    const currentOwnerId = type === "staff" ? schedule.staffId : schedule.pharmacistId;
    return db.swapRequests.some((request) => {
      if (!request || request.status !== "approved" || request.type === "leave") return false;
      const requesterRef = normalizeAssignmentRef(request.requesterScheduleId);
      const targetRef = normalizeAssignmentRef(request.targetScheduleId);
      if (requesterRef === ref) {
        const originalOwnerId = request.requesterOriginalPharmacistId || request.requesterId;
        return currentOwnerId !== originalOwnerId;
      }
      if (targetRef === ref) {
        const originalOwnerId = request.targetOriginalPharmacistId || request.targetId;
        return currentOwnerId !== originalOwnerId;
      }
      return false;
    });
  }

  function shouldShowRxScheduleOnCalendar(user, schedule) {
    if (!isScheduleOwnerEmployedOnDate(schedule?.pharmacistId, schedule?.date)) return false; // 퇴사자: 마지막 근무일 이후 근무표에서 숨김
    // 비정규 근무: 관리자와 '그 근무의 당사자'만 본다(2026-11-11 점주 요청). 다른 직원에게는 안 보임.
    if (schedule?.shiftType === "irregular") return canSeeAdminPrivateSchedule(user) || schedule.pharmacistId === user?.id;
    if (schedule?.pharmacistId !== "emp-bae") return true;
    if (canSeeAdminPrivateSchedule(user)) return true;
    return isDefaultScheduleTime(schedule, schedule.shiftType);
  }

  function shouldShowStaffScheduleOnCalendar(user, schedule) {
    if (!isScheduleOwnerEmployedOnDate(schedule?.staffId, schedule?.date)) return false; // 퇴사자: 마지막 근무일 이후 근무표에서 숨김
    if (schedule?.staffId !== "emp-bae") return true;
    if (canSeeAdminPrivateSchedule(user)) return true;
    return isDefaultScheduleTime(schedule, "staff");
  }

  // 퇴사한 직원이 마지막 근무일(퇴사일) 이후 날짜의 근무에 남아 있어도 화면에는 보이지 않게 한다.
  // (직원 정보를 못 찾으면 정보 부족으로 보고 기존대로 표시한다.)
  function isScheduleOwnerEmployedOnDate(ownerId, date) {
    const employee = getEmployee(ownerId);
    if (!employee || !date) return true;
    return isEmployeeEmployedOnDate(employee, date);
  }

  function canSeeAdminPrivateSchedule(user) {
    return user?.id === "emp-bae" || user?.role === "admin";
  }

  // ===== 퇴사 예정자(마지막 근무일이 저장된 사람) 화면 제한 =====
  // - 마지막 근무일이 있는 달까지만 볼 수 있다(다음 달로 넘기기 비활성).
  // - 마지막 근무일 다음 날부터는 달력 칸을 비워서 보여준다.
  // - 관리자·옵저버는 제한 없음. 로그인 차단은 isEmployeeAccessActive(오늘 > 마지막 근무일)에서 처리.
  function getUserViewMonthLimit(user) {
    if (!user || user.role === "admin") return "";
    const dates = [...db.schedules, ...db.staffSchedules].map(item => item.date.slice(0, 7)).sort();
    const last = dates.at(-1) || getKoreaMonthKey();
    const resignation = user.resignationDate?.slice(0, 7);
    return resignation && resignation < last ? resignation : last;
  }

  function isDateHiddenForUser(user, date) {
    if (!user || user.viewOnly || user.role === "admin" || !date) return false;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(user.resignationDate || "")) return false;
    return date > user.resignationDate;
  }

  function getMonthLimitMessage(user) {
    return user.resignationDate ? `마지막 근무일(${formatDate(user.resignationDate)}) 이후 달은 볼 수 없습니다.` : "생성된 마지막 근무표입니다.";
  }

  function isDefaultScheduleTime(schedule, fallbackType) {
    const actual = getScheduleTimeRange(schedule, fallbackType);
    const defaults = getDefaultTimeRange(fallbackType);
    return actual.start === defaults.start && actual.end === defaults.end;
  }

  function renderMonthbar(options = {}) {
    const [year, month] = monthCursor.split("-").map(Number);
    // 근무표 달력에서만 '오늘' 버튼을 노출한다. 이미 이번 달을 보고 있으면 흐리게(비활성) 표시.
    const showToday = Boolean(options.showToday);
    const isCurrentMonth = monthCursor === getKoreaMonthKey();
    const todayButton = showToday
      ? `<button class="today-button${isCurrentMonth ? " is-current" : ""}" type="button" data-action="month-today" aria-label="오늘로 이동"${isCurrentMonth ? " disabled" : ""}>오늘</button>`
      : "";
    // 퇴사 예정자는 마지막 근무일이 있는 달까지만. 그 다음 달 버튼은 눌리지 않게 한다.
    const viewer = getCurrentUser();
    const monthLimit = getUserViewMonthLimit(viewer);
    const nextDisabled = Boolean(monthLimit) && shiftMonth(monthCursor, 1) > monthLimit;
    return `
      <div class="monthbar${showToday ? " has-today" : ""}">
        <button class="icon-button" type="button" data-action="month-prev" aria-label="이전 달">‹</button>
        <button class="month-title" type="button" data-action="month-today">${year}년 ${month}월</button>
        <button class="icon-button${nextDisabled ? " is-disabled" : ""}" type="button" data-action="month-next" aria-label="다음 달"${nextDisabled ? ` disabled title="${escapeAttr(getMonthLimitMessage(viewer))}"` : ""}>›</button>
        ${todayButton}
      </div>
    `;
  }

  function formatMonthLabel(monthKey) {
    const [year, month] = monthKey.split("-").map(Number);
    return `${year}년 ${month}월`;
  }

  function renderSwap(user) {
    const category = employeeCategory(user);
    const isStaffCoverageOnly = ["staff1", "staff2"].includes(category);
    const pageTitle = user.role === "admin" ? "근무 변경 관리" : "근무 변경";
    const swapGuide = isStaffCoverageOnly
      ? "휴무가 필요한 근무일을 관리자에게 요청할 수 있습니다."
      : "교환하거나, 내 약사 근무를 다른 근무자에게 넘길 수 있습니다.";
    return `
      <section>
        <div class="page-head">
          <div>
            <h1>${pageTitle}</h1>
            <p>${swapGuide}</p>
          </div>
        </div>
        ${renderMonthbar()}
        ${user.role === "admin" ? renderIncomingRequests(user) + renderEmployeePendingRequests(user) : ""}
        ${user.role === "admin" ? renderAdminOverseasSchedulesPanel(user) : ""}
        ${isStaffCoverageOnly ? "" : renderWorkChangeRequestForm(user)}
        ${canManageOverseasSchedule(user) ? renderOverseasScheduleForm(user) : ""}
        ${renderCoverageRequestForm(user)}
        ${user.role === "admin" ? "" : renderIncomingRequests(user)}
        ${user.role === "admin" ? "" : renderMyRequests(user)}
        ${user.role === "admin" ? renderCompletedWorkChangesPanel(user) : ""}
        ${user.role === "admin" ? renderAllRequestsPanel(user) : ""}
      </section>
    `;
  }

  function renderWorkChangeRequestForm(user) {
    const ownSchedules = getAvailableOwnSchedules(user.id);
    // 상대를 바꿔 화면이 다시 그려져도 '내 근무일' 선택이 유지되도록 기억한 값을 반영한다.
    if (!ownSchedules.some((assignment) => assignment.ref === selectedSwapOwnScheduleId)) {
      selectedSwapOwnScheduleId = ownSchedules[0]?.ref || "";
    }
    const ownOptions = ownSchedules
      .map((assignment) => `<option value="${assignment.ref}" ${assignment.ref === selectedSwapOwnScheduleId ? "selected" : ""}>${escapeHtml(assignmentOptionLabel(assignment))}</option>`)
      .join("");
    const targetEmployees = getAvailableSwapTargetEmployees(user.id);
    if (!targetEmployees.some((employee) => employee.id === selectedSwapTargetEmployeeId)) {
      selectedSwapTargetEmployeeId = targetEmployees[0]?.id || "";
    }
    const targetEmployeeOptions = targetEmployees
      .map((employee) => `<option value="${employee.id}" ${employee.id === selectedSwapTargetEmployeeId ? "selected" : ""}>${escapeHtml(workerOptionLabel(employee))}</option>`)
      .join("");
    const targetOptions = getAvailableTargetSchedules(user.id, selectedSwapTargetEmployeeId)
      .map((assignment) => `<option value="${assignment.ref}">${escapeHtml(assignmentOptionLabel(assignment, true))}</option>`)
      .join("");
    const handoffOwnOptions = getAvailableHandoffOwnSchedules(user.id)
      .map((assignment) => `<option value="${assignment.ref}">${escapeHtml(assignmentOptionLabel(assignment))}</option>`)
      .join("");
    const handoffTargetOptions = getAvailableHandoffTargets(user.id)
      .map((employee) => `<option value="${employee.id}">${escapeHtml(workerOptionLabel(employee))}</option>`)
      .join("");
    return `
      <div class="panel">
        <h2>새 근무 변경 요청</h2>
        <div class="mode-switch">
          <input class="mode-radio" id="work-change-exchange" type="radio" name="workChangeMode" checked />
          <input class="mode-radio" id="work-change-handoff" type="radio" name="workChangeMode" />
          <div class="mode-toggle" aria-label="근무 변경 방식">
            <label for="work-change-exchange">교환하기</label>
            <label for="work-change-handoff">넘기기</label>
          </div>
          <div class="mode-panels">
            <div class="mode-panel exchange-panel">
              <p class="item-meta">내 근무와 상대 근무를 서로 바꿉니다.</p>
              <form class="form-grid" data-form="swap-request">
                <label class="field">
                  <span>내 근무일</span>
                  <select class="select" name="ownScheduleId" ${ownOptions ? "" : "disabled"} required>
                    ${ownOptions || `<option>선택 가능한 근무가 없습니다</option>`}
                  </select>
                </label>
                <label class="field">
                  <span>바꿀 상대</span>
                  <select class="select" name="targetEmployeeId" ${targetEmployeeOptions ? "" : "disabled"} required>
                    ${targetEmployeeOptions || `<option>선택 가능한 상대가 없습니다</option>`}
                  </select>
                </label>
                <label class="field">
                  <span>바꿀 상대 근무일</span>
                  <select class="select" name="targetScheduleId" ${targetEmployeeOptions && targetOptions ? "" : "disabled"} required>
                    ${targetOptions || `<option>선택 가능한 상대 근무가 없습니다</option>`}
                  </select>
                </label>
                <button class="primary-button" type="submit" ${ownOptions && targetOptions ? "" : "disabled"}>교환 요청</button>
              </form>
            </div>
            <div class="mode-panel handoff-panel">
              <p class="item-meta">내 약사 근무를 관리자 또는 근무약사에게 넘깁니다. 상대가 승인하면 그 근무자만 바뀝니다.</p>
              <form class="form-grid" data-form="handoff-request">
                <label class="field">
                  <span>넘길 내 근무일</span>
                  <select class="select" name="ownScheduleId" ${handoffOwnOptions ? "" : "disabled"} required>
                    ${handoffOwnOptions || `<option>선택 가능한 약사 근무가 없습니다</option>`}
                  </select>
                </label>
                <label class="field">
                  <span>받을 근무자</span>
                  <select class="select" name="targetEmployeeId" ${handoffTargetOptions ? "" : "disabled"} required>
                    ${handoffTargetOptions || `<option>선택 가능한 근무자가 없습니다</option>`}
                  </select>
                </label>
                <button class="primary-button" type="submit" ${handoffOwnOptions && handoffTargetOptions ? "" : "disabled"}>넘기기 요청</button>
              </form>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  function renderCoverageRequestForm(user) {
    if (!["staff1", "staff2"].includes(employeeCategory(user))) return "";
    const admin = getPrimaryAdmin();
    const coverageOptions = getAvailableCoverageSchedules(user.id)
      .map((assignment) => `<option value="${assignment.ref}">${escapeHtml(assignmentOptionLabel(assignment).replace(" (직원근무)", " 근무"))}</option>`)
      .join("");
    return `
      <div class="panel">
        <h2>관리자 대체 요청</h2>
        <p class="item-meta">휴무 요청을 보내면 승인 후 해당 날짜 직원칸에 ${escapeHtml(admin?.name || "관리자")}님이 배치됩니다.</p>
        <form class="form-grid" data-form="coverage-request">
          <label class="field">
            <span>휴무 요청하는 근무일</span>
            <select class="select" name="ownScheduleId" ${coverageOptions && admin ? "" : "disabled"} required>
              ${coverageOptions || `<option>선택 가능한 근무가 없습니다</option>`}
            </select>
          </label>
          <button class="primary-button" type="submit" ${coverageOptions && admin ? "" : "disabled"}>관리자에게 요청</button>
        </form>
      </div>
    `;
  }

  function renderOverseasScheduleForm(user) {
    const schedules = getOverseasSchedulesForEmployee(user.id, monthCursor);
    return `
      <div class="panel">
        <h2>해외일정 등록</h2>
        <p class="item-meta">근무약사 해외일정을 등록하면 관리자가 해당 월 일정에서 확인할 수 있습니다.</p>
        <form class="form-grid" data-form="overseas-add">
          <label class="field">
            <span>시작일</span>
            <input class="input" name="startDate" type="date" value="${getKoreaDateString()}" required />
          </label>
          <label class="field">
            <span>종료일</span>
            <input class="input" name="endDate" type="date" value="${getKoreaDateString()}" required />
          </label>
          <label class="field full">
            <span>메모</span>
            <input class="input" name="memo" placeholder="예: 일본, 학회, 여행" />
          </label>
          <button class="primary-button full" type="submit">해외일정 등록</button>
        </form>
        <h3>${escapeHtml(formatMonthLabel(monthCursor))} 내 해외일정</h3>
        ${
          schedules.length
            ? `<div class="list">${schedules.map((schedule) => renderOverseasScheduleItem(schedule, user)).join("")}</div>`
            : `<div class="empty-state">해당 월에 등록된 내 해외일정이 없습니다.</div>`
        }
      </div>
    `;
  }

  function renderAdminOverseasSchedulesPanel(user) {
    const schedules = getOverseasSchedulesForMonth(monthCursor);
    return `
      <div class="panel overseas-panel${schedules.length ? " has-overseas" : ""}">
        <h2>✈️ 해외일정 확인${schedules.length ? ` <span class="count-badge">${schedules.length}</span>` : ""}</h2>
        <p class="item-meta">조회 중인 달과 하루라도 겹치는 해외일정을 모두 표시합니다.</p>
        ${
          schedules.length
            ? `<div class="list">${schedules.map((schedule) => renderOverseasScheduleItem(schedule, user, true)).join("")}</div>`
            : `<div class="empty-state">해당 월에 겹치는 해외일정이 없습니다.</div>`
        }
      </div>
    `;
  }

  function renderOverseasScheduleItem(schedule, user, adminMode = false) {
    const employee = getEmployee(schedule.employeeId);
    const canDelete = user?.role === "admin" || user?.id === schedule.employeeId;
    return `
      <article class="list-item overseas-item">
        <div class="item-title">
          <span>${escapeHtml(employee?.name || "알 수 없음")}</span>
          <span class="status-pill status-pending">해외</span>
        </div>
        <div class="overseas-range">${escapeHtml(getOverseasRangeLabel(schedule))}</div>
        ${schedule.memo ? `<div class="item-meta">${escapeHtml(schedule.memo)}</div>` : ""}
        ${adminMode ? `<div class="item-meta">등록일: ${formatDateTime(schedule.createdAt)}</div>` : ""}
        ${
          canDelete
            ? `<div class="button-row overseas-actions"><button class="danger-button request-cancel-button admin-cancel-button" type="button" data-action="delete-overseas" data-id="${schedule.id}">삭제</button></div>`
            : ""
        }
      </article>
    `;
  }

  function renderIncomingRequests(user) {
    const incoming = db.swapRequests
      .filter((request) => request.targetId === user.id && request.status === "pending")
      .filter((request) => !isRequestScheduleDeleted(request))
      .sort(sortByWorkDateAsc);
    const actionableCount = incoming.filter((request) => !isExpiredPendingWorkRequest(request)).length;
    return `
      <div class="panel${incoming.length ? " needs-action-panel" : ""}">
        <h2>⏳ 승인 대기${actionableCount ? ` <span class="count-badge urgent">${actionableCount}</span>` : ""}</h2>
        ${
          incoming.length
            ? `<div class="list">${incoming.map((request) => renderRequestCard(request, user, true, user.role === "admin")).join("")}</div>`
            : `<div class="empty-state">내가 승인해야 할 근무 변경 요청이 없습니다.</div>`
        }
      </div>
    `;
  }

  function renderEmployeePendingRequests(user) {
    const requests = getAdminVisibleRequests()
      .filter((request) => request.status === "pending" && request.targetId !== user.id)
      .sort(sortByWorkDateAsc);
    return `
      <div class="panel${requests.length ? " needs-action-panel" : ""}">
        <h2>직원 간 승인 대기${requests.length ? ` <span class="count-badge urgent">${requests.length}</span>` : ""}</h2>
        ${requests.length ? `<div class="list">${requests.map((request) => renderRequestCard(request, user, false, true)).join("")}</div>` : `<div class="empty-state">직원 간 승인 대기 요청이 없습니다.</div>`}
      </div>
    `;
  }

  function renderMyRequests(user) {
    const mine = db.swapRequests
      .filter((request) => request.requesterId === user.id || request.targetId === user.id)
      .filter((request) => !isRequestScheduleDeleted(request))
      .sort(sortRecent);
    const cutoff = new Date(Date.parse(getKoreaDateString()) - 30 * 86400000).toISOString().slice(0, 10);
    const recent = mine.filter(request => request.status === "pending" || getRequestWorkDates(request).some(date => date >= getKoreaDateString()) || getRequestRecentTime(request).slice(0, 10) >= cutoff);
    const older = mine.filter(request => !recent.includes(request));
    return `
      <div class="panel">
        <h2>내 근무 변경 내역</h2>
        ${
          mine.length
            ? `<div class="list">${recent.map((request) => renderRequestCard(request, user, false, user.role === "admin")).join("")}${older.length ? `<details><summary>이전 내역 ${older.length}건</summary>${older.map(request => renderRequestCard(request,user,false,user.role === "admin")).join("")}</details>` : ""}</div>`
            : `<div class="empty-state">아직 근무 변경 내역이 없습니다.</div>`
        }
      </div>
    `;
  }

  function renderAllRequestsPanel(user) {
    const requests = getAdminVisibleRequests()
      .filter((request) => !isCompletedWorkChange(request))
      .filter((request) => request.status !== "pending")
      .sort(sortByWorkDateAsc);
    if (!requests.length) return "";
    const cutoff = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString();
    const recent = requests.filter((request) => getRequestRecentTime(request) >= cutoff);
    const older = requests.filter((request) => getRequestRecentTime(request) < cutoff);
    return `
      <div class="panel subtle-panel">
        <details>
          <summary class="panel-summary">기타 요청 (거절·취소·연차) <span class="count-badge">${recent.length}</span></summary>
          <div class="list" style="margin-top: 10px;">${recent.length ? recent.map((request) => renderRequestCard(request, user, false, true)).join("") : `<div class="empty-state">최근 60일 내 기타 요청이 없습니다.</div>`}</div>
          ${older.length ? `<details class="older-requests"><summary class="panel-summary">이전 내역 더 보기 <span class="count-badge">${older.length}</span></summary><div class="list">${older.map((request) => renderRequestCard(request, user, false, true)).join("")}</div></details>` : ""}
        </details>
      </div>
    `;
  }

  function renderCompletedWorkChangesPanel(user) {
    const requests = getVisibleCompletedWorkChanges().sort(sortByWorkDateAsc);
    return `
      <div class="panel">
        <h2>✅ 확정된 근무 변경${requests.length ? ` <span class="count-badge">${requests.length}</span>` : ""}</h2>
        <p class="item-meta">오늘 이후 확정된 교환·넘기기·대체 및 관리자 변경 내역을 표시합니다.</p>
        ${
          requests.length
            ? `<div class="list">${requests.map((request) => renderRequestCard(request, user, false, true)).join("")}</div>`
            : `<div class="empty-state">오늘 이후 확정된 근무 변경이 없습니다.</div>`
        }
      </div>
    `;
  }

  function renderRequestCard(request, user, actionable = false, adminMode = false) {
    const isCoverage = request.type === "coverage";
    const isLeave = request.type === "leave";
    const isHandoff = ["handoff", "admin-handoff"].includes(request.type);
    const requester = getEmployee(request.requesterId);
    const target = getEmployee(request.targetId);
    const requesterSchedule = getSwapAssignment(request.requesterScheduleId);
    const targetSchedule = getSwapAssignment(request.targetScheduleId);
    const expired = isExpiredPendingWorkRequest(request);
    const statusText = expired ? "기한 지남" : getRequestStatusText(request.status, request.type);
    const canRequesterCancel = request.status === "pending" && request.requesterId === user?.id;
    // 근무약사 당사자(요청자/상대방)는 교환·넘기기 '승인완료' 건도 본인이 취소할 수 있다.
    const isPartyMember = request.requesterId === user?.id || request.targetId === user?.id;
    const canPartyCancelApproved = canPartyCancelApprovedRequest(request, user) && isPartyMember;
    const canAdminCancel = adminMode && user?.role === "admin" && ["pending", "approved"].includes(request.status);
    const canCancel = canRequesterCancel || canPartyCancelApproved || canAdminCancel;
    const cancelLabel = canAdminCancel ? "관리자 취소" : "요청 취소";
    const requesterOwnerId = request.requesterOriginalPharmacistId || request.requesterId;
    const targetOwnerId = request.targetOriginalPharmacistId || request.targetId;
    const leftLabel = isLeave
      ? `${formatFullDate(request.leaveDate)} 연차`
      : requesterSchedule ? assignmentOptionLabelWithOwner(requesterSchedule, requesterOwnerId, true) : request.requesterWorkDate ? `${formatDate(request.requesterWorkDate)} · ${requester?.name || ""} (삭제된 근무)` : "삭제된 근무";
    const rightLabel = (() => {
      if (isCoverage) return `${target?.name || "배주성"} 직원포지션 대체`;
      if (isLeave) return `${target?.name || "관리자"} 승인`;
      if (isHandoff) return `${target?.name || "받을 근무자"}에게 넘김`;
      return targetSchedule ? assignmentOptionLabelWithOwner(targetSchedule, targetOwnerId, true) : request.targetWorkDate ? `${formatDate(request.targetWorkDate)} · ${target?.name || ""} (삭제된 근무)` : "삭제된 근무";
    })();
    const requestTitle = isLeave
      ? "연차 승인 요청"
      : isCoverage
        ? "관리자 대체 요청"
        : isHandoff
          ? request.status === "pending"
            ? "근무 넘기기 요청"
            : "근무 넘기기 내역"
          : request.status === "pending"
            ? "근무 변경 요청"
            : "근무 변경 내역";
    const statusClass =
      expired ? "status-resigned" : request.status === "approved" ? "status-active" : request.status === "pending" ? "status-pending" : "status-resigned";
    const requestMetaLine = (() => {
      if (expired) return `${requester?.name || "알 수 없음"}님 요청 · 근무일이 지나 승인이 불가능합니다.`;
      if (request.status === "pending") {
        return isHandoff
          ? `${requester?.name || "알 수 없음"}님이 ${target?.name || "알 수 없음"}님에게 넘기기 승인대기`
          : `${requester?.name || "알 수 없음"}님 요청 · ${target?.name || "알 수 없음"}님 승인대기`;
      }
      if (request.status === "approved") {
        if (isLeave) return `${requester?.name || "알 수 없음"}님 연차 처리완료`;
        if (isCoverage) return `${requester?.name || "알 수 없음"}님 직원 근무를 ${target?.name || "알 수 없음"}님이 대체 완료`;
        if (isHandoff) return `${requester?.name || "알 수 없음"}님 근무를 ${target?.name || "알 수 없음"}님에게 넘김 완료`;
        return `${requester?.name || "알 수 없음"}님과 ${target?.name || "알 수 없음"}님의 승인완료`;
      }
      if (isLeave) return `${requester?.name || "알 수 없음"}님 연차 요청`;
      if (isCoverage) return `${requester?.name || "알 수 없음"}님 관리자 대체 요청`;
      if (isHandoff) return `${requester?.name || "알 수 없음"}님이 ${target?.name || "알 수 없음"}님에게 근무 넘기기 요청`;
      return `${requester?.name || "알 수 없음"}님과 ${target?.name || "알 수 없음"}님의 근무 변경 요청`;
    })();
    // 직원 변경 결과로 관리자(본인) 근무가 되는 건은 눈에 띄게 '내 근무'로 표시한다.
    const affectsMe = request.status === "approved" && isPartyMember;
    return `
      <article class="list-item ${request.status === "pending" ? "" : "dim"} ${affectsMe ? "result-mine" : ""}">
        <div class="item-title">
          <span>${requestTitle}${affectsMe ? ` <span class="mine-badge">내 근무</span>` : ""}</span>
          <span class="status-pill ${statusClass}">${statusText}</span>
        </div>
        <div class="swap-pair" aria-label="교체 근무 내용">
          <div>${escapeHtml(leftLabel)}</div>
          <strong>${isCoverage || isLeave || isHandoff ? "→" : "&lt;-&gt;"}</strong>
          <div>${escapeHtml(rightLabel)}</div>
        </div>
        <div class="item-meta">
          ${escapeHtml(requestMetaLine)}<br />
          요청일: ${formatDateTime(request.createdAt)}
          ${request.approvedAt ? `<br />처리일: ${formatDateTime(request.approvedAt)}` : ""}
          ${request.rejectedAt ? `<br />거절일: ${formatDateTime(request.rejectedAt)}` : ""}
          ${request.cancelledAt ? `<br />취소일: ${formatDateTime(request.cancelledAt)}` : ""}
          ${request.cancelReason ? `<br />${escapeHtml(request.cancelReason)}` : ""}
        </div>
        ${
          actionable
            ? `<div class="button-row" style="margin-top: 10px;">
                <button class="primary-button" type="button" data-action="approve-request" data-id="${request.id}"${expired ? ' disabled title="근무일이 지났습니다."' : ""}>승인</button>
                ${expired ? "" : `<button class="danger-button" type="button" data-action="reject-request" data-id="${request.id}">거절</button>`}
              </div>`
            : ""
        }
        ${
          canCancel
            ? `<div class="button-row" style="margin-top: 10px;">
                <button class="danger-button request-cancel-button ${canAdminCancel ? "admin-cancel-button" : ""}" type="button" data-action="cancel-request" data-id="${request.id}">${cancelLabel}</button>
              </div>`
            : ""
        }
      </article>
    `;
  }

  function renderSalary(user) {
    if (user.role === "admin") {
      return renderAdminSalary(user);
    }
    // 옵저버는 실제 직원 급여 대신 그럴듯한 가짜 통계만 본다.
    const stats = user.viewOnly ? OBSERVER_SALARY_STATS : getSalaryStats(user.id, monthCursor);
    const salaryConfig = user.viewOnly
      ? { salaryType: "hourly", weekdayHourlyRate: 32000, weekendHourlyRate: 37000, monthlySalary: 0 }
      : getSalaryConfigForDate(user, getMonthEndDate(monthCursor));
    return `
      <section>
        <div class="page-head">
          <div>
            <h1>내 급여</h1>
            <p>개인 급여는 로그인한 본인에게만 표시됩니다.</p>
          </div>
        </div>
        ${renderMonthbar()}
        <div class="panel">
          <h2>${escapeHtml(user.name)} 급여 예상</h2>
          <div class="salary-hero">
            <span>예상 급여</span>
            <strong>${formatWon(stats.totalPay)}</strong>
          </div>
          <div class="summary-grid compact">
            <div class="metric compact"><span>근무</span><strong>${stats.totalCount}회</strong></div>
            <div class="metric compact"><span>총 시간</span><strong>${formatHours(stats.totalHours)}시간</strong></div>
            <div class="metric compact"><span>평일</span><strong>${formatHours(stats.weekdayHours)}시간</strong></div>
            <div class="metric compact"><span>주말/공휴일</span><strong>${formatHours(stats.weekendHours)}시간</strong></div>
            ${
              salaryConfig.salaryType === "fixed"
                ? `<div class="metric compact"><span>고정급</span><strong>${formatWon(stats.fixedPay)}</strong></div>`
                : `<div class="metric compact"><span>평일 급여</span><strong>${formatWon(stats.weekdayPay)}</strong></div>
                   <div class="metric compact"><span>주말/공휴일 급여</span><strong>${formatWon(stats.weekendPay)}</strong></div>`
            }
            ${stats.tenCount ? `<div class="metric compact"><span>10-10</span><strong>${stats.tenCount}회</strong></div>` : ""}
            ${stats.eightCount ? `<div class="metric compact"><span>10-8</span><strong>${stats.eightCount}회</strong></div>` : ""}
            ${stats.staffCount ? `<div class="metric compact"><span>직원 근무</span><strong>${stats.staffCount}회</strong></div>` : ""}
          </div>
          ${renderSalaryRows(stats)}
          <p class="item-meta">${user.viewOnly ? "시급 평일 32,000원 / 주말·공휴일 37,000원" : salaryBasisText(user)} 기준입니다. 근무시간을 수정하면 선택한 시작/종료 시간 기준으로 계산합니다.</p>
        </div>
        ${user.viewOnly ? "" : renderShareControls(user.id)}
      </section>
    `;
  }

  function renderAdminSalary() {
    const workers = db.employees
      .filter((employee) => employee.role !== "admin" || employee.id === "emp-bae")
      // 그 달에 재직하지 않은 사람(퇴사한 달 이후 등)은 급여관리에서 제외한다. 직원관리와 동일 기준.
      .filter((employee) => isEmployeeVisibleInMonth(employee, monthCursor))
      .map((employee) => ({ employee, stats: getSalaryStats(employee.id, monthCursor) }))
      .sort((a, b) => {
        if (a.employee.id === "emp-bae") return -1;
        if (b.employee.id === "emp-bae") return 1;
        return b.stats.totalPay - a.stats.totalPay;
      });
    const totalPayroll = workers.reduce((sum, row) => sum + row.stats.totalPay, 0);
    return `
      <section>
        <div class="page-head">
          <div>
            <h1>급여관리</h1>
            <p>관리자는 약사와 직원의 시급제/고정급 급여를 함께 확인합니다.</p>
          </div>
        </div>
        ${renderMonthbar()}
        <div class="salary-hero payroll-total-hero">
          <div>
            <span>전체 예상 급여</span>
            <strong>${formatWon(totalPayroll)}</strong>
          </div>
          <p>관리자 포함 ${workers.length}명 합산</p>
        </div>
        <div class="panel">
          <h2>직원별 급여 계산</h2>
          <div class="payroll-list">
            ${workers.map(({ employee, stats }) => renderPayrollCard(employee, stats)).join("")}
          </div>
        </div>
      </section>
    `;
  }

  function renderLeave(user) {
    const leavePeriodStart = getLeavePeriodStart(user);
    const leaveDates = getLeaveDatesInCurrentPeriod(user);
    const pendingLeaves = getLeaveRequests(user.id, "pending", leavePeriodStart);
    const used = leaveDates.length;
    const remaining = Math.max(Number(user.leaveAllowance || 0) - used - pendingLeaves.length, 0);
    return `
      <section>
        <div class="page-head">
          <div>
            <h1>연차관리</h1>
            <p>사용 날짜를 관리자에게 승인 요청하고 남은 연차를 확인합니다.</p>
          </div>
        </div>
        <div class="panel">
          <h2>${escapeHtml(user.name)} 연차</h2>
          <div class="salary-hero leave-hero">
            <span>남은 연차</span>
            <strong>${remaining}개</strong>
          </div>
          <div class="summary-grid compact">
            <div class="metric compact"><span>제공 연차</span><strong>${Number(user.leaveAllowance || 0)}개</strong></div>
            <div class="metric compact"><span>처리완료</span><strong>${used}개</strong></div>
            <div class="metric compact"><span>승인대기</span><strong>${pendingLeaves.length}개</strong></div>
            <div class="metric compact"><span>연차 기준일</span><strong>${leavePeriodStart ? formatDate(leavePeriodStart) : "-"}</strong></div>
          </div>
          <form class="form-grid" data-form="leave-add" style="margin-top: 12px;">
            <label class="field">
              <span>연차 사용 날짜</span>
              <input class="input" name="leaveDate" type="date" required />
            </label>
            <button class="primary-button" type="submit">관리자에게 승인 요청</button>
          </form>
        </div>
        <div class="panel">
          <h2>승인 대기</h2>
          ${
            pendingLeaves.length
              ? `<div class="list">${pendingLeaves.map((request) => renderRequestCard(request, user, false)).join("")}</div>`
              : `<div class="empty-state">승인 대기 중인 연차 요청이 없습니다.</div>`
          }
        </div>
        <div class="panel">
          <h2>처리완료 날짜</h2>
          ${
            leaveDates.length
              ? `<div class="list">${leaveDates
                  .map(
                    (date) => `
                      <div class="list-item leave-item">
                        <div>
                          <strong>${formatFullDate(date)}</strong>
                          <div class="item-meta">${getHoliday(date)?.name || (isWeekendDate(date) ? "주말/공휴일" : "평일")}</div>
                        </div>
                      </div>
                    `,
                  )
                  .join("")}</div>`
              : `<div class="empty-state">처리완료된 연차 사용일이 없습니다.</div>`
          }
        </div>
      </section>
    `;
  }

  function renderSalaryRows(stats) {
    if (!stats.rows?.length) return "";
    return `<details class="payroll-details"><summary>근무별 내역</summary><div class="list">${stats.rows.map(row => `<div class="list-item"><b>${escapeHtml(row.label)}</b><div class="item-meta">${formatHours(row.hours)}시간 · ${row.exception ? "주말급(예외)" : row.weekend ? "주말/공휴일" : "평일"} · ${formatWon(row.hourlyRate)}/시간</div><strong>${formatWon(row.pay)}</strong></div>`).join("")}${stats.fixedPay ? `<div>고정급 ${formatWon(stats.fixedPay)}</div>` : ""}</div></details>`;
  }
  function renderPayrollCard(employee, stats) {
    return `
      <article class="payroll-card">
        <div class="payroll-main">
          <div class="payroll-person">
            <b>${escapeHtml(employee.name)}</b>
            <span>${escapeHtml(employeeDisplayRole(employee))} · ${employeeStatusText(employee)}</span>
          </div>
          <div class="payroll-total">
            <strong>${formatWon(stats.totalPay)}</strong>
            <span>예상 급여</span>
          </div>
        </div>
        <details class="payroll-details">
          <summary>상세내역</summary>
          <div class="payroll-detail-grid">
            <span>근무</span><b>${stats.totalCount}회 (${workBreakdownText(stats)})</b>
            <span>평일</span><b>${formatHours(stats.weekdayHours)}시간 / ${formatWon(stats.weekdayPay)}</b>
            <span>주말/공휴일</span><b>${formatHours(stats.weekendHours)}시간 / ${formatWon(stats.weekendPay)}</b>
            ${stats.fixedPay ? `<span>고정급 반영</span><b>${formatWon(stats.fixedPay)}</b>` : ""}
            <span>급여 기준</span><b>${salaryBasisText(employee)}</b>
          </div>
        </details>
        ${renderSalaryRows(stats)}
      </article>
    `;
  }

  function renderAdmin(user) {
    return `
      <section>
        <div class="page-head">
          <div>
            <h1>관리자 메뉴</h1>
            <p>월별 근무표, 공휴일, 교체 기록을 관리합니다.</p>
          </div>
        </div>
        ${renderMonthbar()}
        <div class="admin-stack">
          ${renderAdminWorkChange()}
          ${renderScheduleAdmin()}
          ${renderHolidayAdmin()}
          ${renderAuditPanel(user)}
          ${renderShareControls(user.id, true)}
        </div>
      </section>
    `;
  }

  function renderEmployeeManagement() {
    return `
      <section>
        <div class="page-head">
          <div>
            <h1>직원관리</h1>
            <p>직원 아이디 부여, 급여 기준, 재직 상태, 연차 기본 수량을 관리합니다.</p>
          </div>
        </div>
        ${renderMonthbar()}
        ${renderEmployeeAdmin()}
      </section>
    `;
  }

  let showResignedEmployees = false;
  function renderEmployeeAdmin() {
    const employees = db.employees
      .slice()
      .filter((employee) => employee.id !== "emp-old" || employee.status !== "resigned" || db.schedules.some(item=>item.pharmacistId===employee.id) || db.staffSchedules.some(item=>item.staffId===employee.id) || db.swapRequests.some(item=>item.requesterId===employee.id||item.targetId===employee.id))
      .filter((employee) => isEmployeeVisibleInMonth(employee, monthCursor) || (showResignedEmployees && employee.status === "resigned"))
      .sort((a, b) => {
        if (a.id === "emp-bae") return -1;
        if (b.id === "emp-bae") return 1;
        return 0;
      });
    const selectedEmployee = getSelectedEmployeeForAdmin(employees);
    return `
      <div class="panel">
        <h2>직원 등록 및 상태</h2>
        <form class="form-grid wide employee-config-form" data-form="employee-add" data-role-kind="staff2">
          <label class="field">
            <span>이름</span>
            <input class="input" name="name" required />
          </label>
          <label class="field">
            <span>로그인 아이디</span>
            <input class="input" name="loginId" required />
          </label>
          <label class="field">
            <span>입사일</span>
            <input class="input" name="hireDate" type="date" value="${adminSelectedDate}" />
          </label>
          <div class="notice full">신규 직원 초기비밀번호는 1111로 설정됩니다. 첫 로그인 때 본인이 새 비밀번호를 설정합니다.</div>
          ${issuedPasswordNotice ? `<div class="notice password-notice full"><span>최근 발급 비밀번호</span><strong>${escapeHtml(issuedPasswordNotice)}</strong></div>` : ""}
          <label class="field">
            <span>구분</span>
            <select class="select" name="roleKind">
              ${roleKindOptions("staff2")}
            </select>
          </label>
          <label class="field">
            <span>급여 방식</span>
            <select class="select" name="salaryType">
              <option value="hourly">시급제</option>
              <option value="fixed">고정급</option>
            </select>
          </label>
          <label class="field">
            <span>평일 시급</span>
            <input class="input" name="weekdayHourlyRate" type="number" min="0" step="100" value="10000" required />
          </label>
          <label class="field">
            <span>주말 시급</span>
            <input class="input" name="weekendHourlyRate" type="number" min="0" step="100" value="12000" required />
          </label>
          <label class="field">
            <span>월 고정급</span>
            <input class="input" name="monthlySalary" type="number" min="0" step="10000" value="0" required />
          </label>
          <label class="field leave-allowance-field">
            <span>연차 수(직원1만)</span>
            <input class="input" name="leaveAllowance" type="number" min="0" step="0.5" value="0" disabled />
          </label>
          <div class="notice full">근무표 반영 정보를 넣으면 선택한 시작일부터 해당 달 말일까지 자동으로 근무표에 배치합니다. 정원이 찬 날짜는 건너뜁니다.</div>
          <label class="field">
            <span>적용 시작일</span>
            <input class="input" name="workStartDate" type="date" value="${adminSelectedDate}" />
          </label>
          <div class="field full">
            <span>근무 요일/시간</span>
            ${workPatternEditor(defaultWorkPatterns([6, 0], 10, 8.5))}
          </div>
          <button class="primary-button full" type="submit">직원 등록</button>
        </form>
        <button type="button" class="secondary-button" data-action="toggle-resigned">${showResignedEmployees ? "퇴사자 숨기기" : "퇴사자 보기"}</button>
        <h3>직원 선택 <small>${escapeHtml(formatMonthLabel(monthCursor))} 기준</small></h3>
        <div class="item-meta employee-picker-note">입사월부터 표시되고, 마지막 근무일이 있는 달까지만 목록에 표시됩니다.</div>
        <div class="employee-picker">
          ${employees.map((employee) => renderEmployeePickerButton(employee, selectedEmployee?.id)).join("")}
        </div>
        ${selectedEmployee ? renderEmployeeRow(selectedEmployee) : `<div class="empty-state">수정할 직원을 선택해주세요.</div>`}
      </div>
    `;
  }

  function getSelectedEmployeeForAdmin(employees) {
    const selected = employees.find((employee) => employee.id === selectedEmployeeId) || employees[0] || null;
    selectedEmployeeId = selected?.id || "";
    return selected;
  }

  function renderEmployeePickerButton(employee, selectedId) {
    return `
      <button class="employee-picker-button ${employee.id === selectedId ? "active" : ""}" type="button" data-action="select-employee" data-id="${employee.id}">
        <strong>${escapeHtml(employee.name)}</strong>
        <small>${escapeHtml(employeeDisplayRole(employee))}</small>
      </button>
    `;
  }

  function renderEmployeeRow(employee) {
    return `
      <article class="employee-card" data-employee-row="${employee.id}" data-role-kind="${getEmployeeRoleKind(employee)}">
        <div class="employee-card-head">
          <div>
            <strong>${escapeHtml(employee.name)}</strong>
            ${renderEmployeeCardSummary(employee)}
          </div>
          <span class="status-pill ${employee.status === "active" ? "status-active" : "status-resigned"}">${employeeStatusText(employee)}</span>
        </div>
        <div class="form-grid wide employee-edit-grid">
          <label class="field">
            <span>이름</span>
            <input class="mini-input" name="name" value="${escapeAttr(employee.name)}" />
          </label>
          <label class="field">
            <span>로그인 아이디</span>
            <input class="mini-input" value="${escapeAttr(employee.loginId)}" disabled />
          </label>
          <label class="field">
            <span>입사일</span>
            <input class="mini-input" name="hireDate" type="date" value="${escapeAttr(employee.hireDate || employee.firstWorkStartDate || employee.workStartDate || "")}" />
          </label>
          <label class="field">
            <span>구분</span>
            <select class="mini-select" name="roleKind">
              ${roleKindOptions(getEmployeeRoleKind(employee))}
            </select>
          </label>
          <label class="field">
            <span>상태</span>
            <select class="mini-select" name="status">
              <option value="active" ${employee.status === "active" ? "selected" : ""}>재직중</option>
              <option value="resigned" ${employee.status === "resigned" ? "selected" : ""}>퇴사</option>
            </select>
          </label>
          <label class="field">
            <span>급여 방식</span>
            <select class="mini-select" name="salaryType">
              <option value="hourly" ${employee.salaryType === "hourly" ? "selected" : ""}>시급제</option>
              <option value="fixed" ${employee.salaryType === "fixed" ? "selected" : ""}>고정급</option>
            </select>
          </label>
          <label class="field">
            <span>평일 시급</span>
            <input class="mini-input" name="weekdayHourlyRate" type="number" min="0" step="100" value="${Number(employee.weekdayHourlyRate)}" />
          </label>
          <label class="field">
            <span>주말 시급</span>
            <input class="mini-input" name="weekendHourlyRate" type="number" min="0" step="100" value="${Number(employee.weekendHourlyRate)}" />
          </label>
          <label class="field">
            <span>월 고정급</span>
            <input class="mini-input" name="monthlySalary" type="number" min="0" step="10000" value="${Number(employee.monthlySalary)}" />
          </label>
          <label class="field leave-allowance-field">
            <span>연차 수(직원1만)</span>
            <input class="mini-input" name="leaveAllowance" type="number" min="0" step="0.5" value="${Number(employee.leaveAllowance)}" ${getEmployeeRoleKind(employee) === "staff1" ? "" : "disabled"} />
          </label>
          <div class="field full">
            <span>요일별 근무 시간</span>
            ${workPatternEditor(employee.workPatterns)}
          </div>
          <label class="field">
            <span>적용 시작일</span>
            <input class="mini-input" name="workStartDate" type="date" value="${escapeAttr(employee.workStartDate || employee.salaryEffectiveDate || adminSelectedDate)}" />
          </label>
          <label class="field">
            <span>마지막 근무일</span>
            <input class="mini-input" name="resignationDate" type="date" value="${escapeAttr(employee.resignationDate || "")}" />
          </label>
          <div class="field">
            <span>시급 점검일(매년) · 💰 표시 날짜</span>
            <div class="month-day-picker">
              <select class="mini-select" name="salaryReviewMonth">${monthDayOptions(Number(getSalaryReviewMonthDay(employee).slice(0, 2)) || 0, Number(getSalaryReviewMonthDay(employee).slice(3)) || 0).months}</select>
              <select class="mini-select" name="salaryReviewDay">${monthDayOptions(Number(getSalaryReviewMonthDay(employee).slice(0, 2)) || 0, Number(getSalaryReviewMonthDay(employee).slice(3)) || 0).days}</select>
            </div>
          </div>
        </div>
        ${renderEmployeeLeaveAdmin(employee)}
        <div class="salary-adjust-box">
          <div class="salary-adjust-title">💰 시급 조정 <span class="salary-adjust-note">근무표는 그대로 두고, 정한 날짜부터 급여 계산만 바뀝니다</span></div>
          <div class="form-grid wide">
            <label class="field">
              <span>적용 시작일</span>
              <input class="mini-input" name="salaryAdjDate" type="date" value="${escapeAttr(getKoreaDateString())}" />
            </label>
            <label class="field">
              <span>평일 시급</span>
              <input class="mini-input" name="salaryAdjWeekday" type="number" min="0" step="100" value="${Number(employee.weekdayHourlyRate)}" />
            </label>
            <label class="field">
              <span>주말 시급</span>
              <input class="mini-input" name="salaryAdjWeekend" type="number" min="0" step="100" value="${Number(employee.weekendHourlyRate)}" />
            </label>
            <label class="field">
              <span>월 고정급</span>
              <input class="mini-input" name="salaryAdjMonthly" type="number" min="0" step="10000" value="${Number(employee.monthlySalary)}" />
            </label>
          </div>
          ${salaryChangesSummaryHtml(employee)}
          <button class="secondary-button" type="button" data-action="adjust-salary" data-id="${employee.id}">이 날짜부터 시급 적용</button>
        </div>
        <div class="employee-card-actions">
          <button class="secondary-button" type="button" data-action="save-employee" data-id="${employee.id}">설정 저장</button>
          <button class="danger-button" type="button" data-action="reset-password" data-id="${employee.id}">비밀번호 초기화</button>
        </div>
        ${renderShareControls(employee.id)}
      </article>
    `;
  }

  // 직원의 시급 변경 이력을 간단히 보여준다(적용일 → 금액).
  function salaryChangesSummaryHtml(employee) {
    const changes = normalizeSalaryChanges(employee);
    if (!changes.length) return "";
    const rows = changes
      .map((change) => {
        const label = change.effectiveDate === "0000-00-00" ? "처음" : formatDate(change.effectiveDate);
        const amount =
          change.salaryType === "fixed"
            ? `월급 ${formatWon(change.monthlySalary)}`
            : `평일 ${formatWon(change.weekdayHourlyRate)} · 주말 ${formatWon(change.weekendHourlyRate)}`;
        return `<li><b>${escapeHtml(label)}</b>부터 · ${escapeHtml(amount)}</li>`;
      })
      .join("");
    return `<div class="salary-history-wrap"><div class="salary-history-title">시급 이력</div><ul class="salary-history">${rows}</ul></div>`;
  }

  function renderEmployeeCardSummary(employee) {
    const hireDate = getEmployeeHireDate(employee);
    const firstWorkDate = getEmployeeFirstWorkStartDate(employee);
    const tenureText = firstWorkDate ? formatTenureFrom(firstWorkDate) : "";
    const workSummary = workPatternSummary(employee);
    const salaryReviewText = getSalaryReviewStatusText(employee); // 직원관리는 관리자(마스터) 전용 화면
    return `
      <div class="employee-card-meta">
        <span class="employee-meta-chip">ID ${escapeHtml(employee.loginId)}</span>
        <span class="employee-meta-chip">${escapeHtml(employeeDisplayRole(employee))}</span>
        ${employee.mustChangePassword ? `<span class="employee-meta-chip warning">비밀번호 설정 필요</span>` : ""}
        ${salaryReviewText ? `<span class="employee-meta-chip salary-review">${escapeHtml(salaryReviewText)}</span>` : ""}
      </div>
      <div class="employee-card-info">
        ${hireDate ? `<span>입사 ${escapeHtml(formatDate(hireDate))}</span>` : ""}
        ${firstWorkDate ? `<span>첫 근무 ${escapeHtml(formatDate(firstWorkDate))}</span>` : ""}
        ${tenureText ? `<span>${escapeHtml(tenureText)}</span>` : ""}
      </div>
      <div class="employee-card-info subtle">
        <span>${escapeHtml(employeeRecentStartText(employee))}</span>
      </div>
      ${workSummary ? `<div class="employee-work-summary">${escapeHtml(workSummary)}</div>` : ""}
    `;
  }

  function renderEmployeeLeaveAdmin(employee) {
    if (getEmployeeRoleKind(employee) !== "staff1") return "";
    const periodStart = getLeavePeriodStart(employee);
    const leaveDates = getLeaveDatesInCurrentPeriod(employee);
    const pendingLeaves = getLeaveRequests(employee.id, "pending", periodStart);
    const used = leaveDates.length;
    const pending = pendingLeaves.length;
    const remaining = Math.max(Number(employee.leaveAllowance || 0) - used - pending, 0);
    return `
      <div class="employee-leave-admin">
        <div class="employee-leave-head">
          <div>
            <strong>직원1 연차 직접 관리</strong>
            <span>사용 ${used}개 · 승인대기 ${pending}개 · 잔여 ${remaining}개</span>
          </div>
          <span class="status-pill">기준 ${periodStart ? formatDate(periodStart) : "-"}</span>
        </div>
        <div class="form-grid compact-grid">
          <label class="field leave-allowance-field">
            <span>연차 기준 시작일</span>
            <input class="mini-input" name="leaveCycleStartDate" type="date" value="${escapeAttr(employee.leaveCycleStartDate || employee.workStartDate || employee.hireDate || "")}" />
          </label>
          <label class="field">
            <span>연차 사용 날짜</span>
            <input class="mini-input" data-admin-leave-date="${employee.id}" type="date" value="${getKoreaDateString()}" />
          </label>
          <button class="secondary-button" type="button" data-action="admin-add-leave" data-id="${employee.id}">연차 추가</button>
        </div>
        ${
          leaveDates.length
            ? `<div class="leave-chip-list">${leaveDates
                .map(
                  (date) => `
                    <span class="leave-chip">
                      ${formatDate(date)}
                      <button type="button" data-action="admin-delete-leave" data-id="${employee.id}" data-date="${date}" aria-label="${formatDate(date)} 연차 삭제">×</button>
                    </span>
                  `,
                )
                .join("")}</div>`
            : `<div class="empty-state compact">등록된 연차 사용일이 없습니다.</div>`
        }
      </div>
    `;
  }

  function adminAssignmentOptions(date) {
    return '<option value="">근무 선택</option>' + getAllAssignments("").filter(item => item.date === date).map(item => `<option value="${escapeAttr(item.ref)}">${escapeHtml(assignmentOptionLabel(item,true))}</option>`).join("");
  }
  function renderAdminWorkChange() {
    const date = adminSelectedDate;
    const people = db.employees.map(employee => `<option value="${escapeAttr(employee.id)}">${escapeHtml(employee.name)}</option>`).join("");
    const field = (key, title) => `<label class="field"><span>${title} 날짜</span><input class="input" type="date" name="${key}Date" value="${date}" data-admin-work-date="${key}" required /></label><label class="field"><span>${title} 근무</span><select class="input" name="${key}" required>${adminAssignmentOptions(date)}</select></label>`;
    return `<div class="panel"><h2>근무 맞바꾸기 / 넘기기 (관리자)</h2><form class="form-grid wide" data-form="admin-swap">${field("first","근무 A")}${field("second","근무 B")}<button class="primary-button full">맞바꾸기</button></form><form class="form-grid wide" data-form="admin-handoff">${field("first","넘길 근무")}<label class="field"><span>받을 사람</span><select class="input" name="targetEmployeeId" required><option value="">선택</option>${people}</select></label><button class="primary-button full">넘기기</button></form></div>`;
  }
  function adminWorkChange(data, user, handoff) {
    if (user.role !== "admin") return showToast("관리자만 처리할 수 있습니다.");
    const first = getSwapAssignment(data.first), second = handoff ? null : getSwapAssignment(data.second);
    if (!first || (!handoff && !second) || first.ref === second?.ref) return showToast("근무를 선택해주세요.");
    const requester = getEmployee(first.personId), target = getEmployee(handoff ? data.targetEmployeeId : second.personId);
    if (!requester || !target || requester.id === target.id) return showToast("다른 근무자를 선택해주세요.");
    if (hasPendingForSchedule(first.ref) || (second && hasPendingForSchedule(second.ref))) return showToast("승인 대기 중인 근무입니다.");
    if (!isEmployeeAvailableForScheduleDate(target, first.date) || (second && !isEmployeeAvailableForScheduleDate(requester, second.date))) return showToast("해당 날짜에 근무할 수 없는 직원입니다.");
    const duplicate = handoff ? getHandoffDuplicateMessage(target.id, first) : getSwapDuplicateMessage(requester.id,target.id,first,second);
    if (duplicate) return showToast(duplicate);
    if ((first.date < getKoreaDateString() || second?.date < getKoreaDateString()) && !window.confirm("지난 근무이며 급여도 변경됩니다. 진행하시겠습니까?")) return;
    if (!(handoff ? canHandoffEmployee(requester) && canHandoffEmployee(target) : canSwapEmployees(requester,target)) && !window.confirm("일반 직원 변경 가능 조합과 다릅니다. 진행하시겠습니까?")) return;
    const record = { id: makeId("swap"), type: handoff ? "admin-handoff" : "admin-swap", requesterId: requester.id, targetId: target.id, requesterScheduleId:first.ref, targetScheduleId:second?.ref||"", requesterAssignmentType:first.type, targetAssignmentType:second?.type||first.type, requesterOriginalPharmacistId:requester.id, targetOriginalPharmacistId:target.id, status:"approved", createdAt:nowIso(), approvedAt:nowIso(), approvedBy:user.id, rejectedAt:"", cancelledAt:"" };
    setAssignmentPerson(first.ref,target.id);
    if(second) setAssignmentPerson(second.ref,requester.id);
    db.swapRequests.push(record);
    addAudit(user.id, handoff ? "관리자가 근무를 넘겼습니다." : "관리자가 근무를 맞바꿨습니다.");
    saveDb(); showToast("근무 변경 완료"); render();
  }
  function renderScheduleAdmin() {
    const activePharmacists = getSchedulableEmployees();
    const activeStaffWorkers = getStaffSchedulableEmployees();
    const schedules = getSchedulesByDate(adminSelectedDate);
    const staffSchedules = getStaffSchedulesByDate(adminSelectedDate);
    return `
      <div class="panel">
        <h2>근무표 등록 및 수정</h2>
        <form class="form-grid" data-form="schedule-add" data-schedule-kind="10pm">
          <label class="field">
            <span>날짜</span>
            <input class="input" name="date" type="date" value="${adminSelectedDate}" required />
          </label>
          <label class="field">
            <span>근무 종류</span>
            <select class="select" name="shiftType" required>
              <option value="10pm">10-10 (10시 마감 · 12시간)</option>
              <option value="8pm">10-8 (8시 마감 · 10시간)</option>
              <option value="irregular">비정규 근무(시간 직접 입력)</option>
              <option value="staff">${STAFF_SHIFT_META.label}</option>
            </select>
          </label>
          <label class="field">
            <span>시작 시간</span>
            <select class="select" name="startHour">
              ${timeOptions(10)}
            </select>
          </label>
          <label class="field">
            <span>종료 시간</span>
            <select class="select" name="endHour">
              ${timeOptions(10)}
            </select>
          </label>
          <label class="field schedule-rx-worker">
            <span>근무자</span>
            <select class="select" name="pharmacistId" required>
              ${activePharmacists.map((employee) => `<option value="${employee.id}">${escapeHtml(workerOptionLabel(employee))}</option>`).join("")}
            </select>
          </label>
          <label class="field schedule-staff-worker">
            <span>직원 근무자</span>
            <select class="select" name="staffId">
              ${activeStaffWorkers.map((employee) => `<option value="${employee.id}">${escapeHtml(employee.name)}</option>`).join("")}
            </select>
          </label>
          <button class="primary-button" type="submit">근무 추가</button>
          <div class="notice full">10-10, 10-8 외 시간으로 바꾸면 선택한 시작/종료 시간 기준으로 급여 시간이 계산됩니다.</div>
        </form>
        <label class="field" style="margin-top: 14px;">
          <span>수정할 날짜</span>
          <input class="input" name="adminWorkDate" type="date" value="${adminSelectedDate}" />
        </label>
        ${
          schedules.length || staffSchedules.length
            ? `<div class="list">${schedules
                .map(
                  (schedule) => `
                    <div class="list-item">
                      <div class="form-grid">
                        <label class="field">
                          <span>근무 종류</span>
                          <select class="select" data-schedule-shift="${schedule.id}">
                            <option value="10pm" ${schedule.shiftType === "10pm" ? "selected" : ""}>10-10</option>
                            <option value="8pm" ${schedule.shiftType === "8pm" ? "selected" : ""}>10-8</option>
                            <option value="irregular" ${schedule.shiftType === "irregular" ? "selected" : ""}>비정규 근무</option>
                          </select>
                        </label>
                        <label class="field">
                          <span>시작 시간</span>
                          <select class="select" data-schedule-start="${schedule.id}">
                            ${timeOptions(getScheduleTimeRange(schedule).start)}
                          </select>
                        </label>
                        <label class="field">
                          <span>종료 시간</span>
                          <select class="select" data-schedule-end="${schedule.id}">
                            ${timeOptions(getScheduleTimeRange(schedule).end)}
                          </select>
                        </label>
                        <label class="field">
                          <span>근무자 · ${formatHours(getRxScheduleHours(schedule))}시간</span>
                          <select class="select" data-schedule-select="${schedule.id}">
                            ${activePharmacists
                              .map(
                                (employee) =>
                                  `<option value="${employee.id}" ${employee.id === schedule.pharmacistId ? "selected" : ""}>${escapeHtml(workerOptionLabel(employee))}</option>`,
                              )
                              .join("")}
                          </select>
                        </label>
                        <label class="field">
                          <span>급여 계산</span>
                          <label class="weekday-check weekend-pay-check">
                            <input type="checkbox" data-schedule-weekend-pay="${schedule.id}" ${schedule.payAsWeekend ? "checked" : ""} />
                            <span>주말 시급으로 계산 (예외)</span>
                          </label>
                        </label>
                        <div class="button-row">
                          <button class="secondary-button" type="button" data-action="save-schedule" data-id="${schedule.id}">저장</button>
                          <button class="danger-button" type="button" data-action="delete-schedule" data-id="${schedule.id}">삭제</button>
                        </div>
                      </div>
                    </div>
                  `,
                )
                .join("")}
                ${staffSchedules
                  .map(
                    (schedule) => `
                      <div class="list-item">
                        <div class="form-grid">
                          <label class="field">
                            <span>직원근무 시작</span>
                            <select class="select" data-staff-schedule-start="${schedule.id}">
                              ${timeOptions(getScheduleTimeRange(schedule, "staff").start)}
                            </select>
                          </label>
                          <label class="field">
                            <span>직원근무 종료</span>
                            <select class="select" data-staff-schedule-end="${schedule.id}">
                              ${timeOptions(getScheduleTimeRange(schedule, "staff").end)}
                            </select>
                          </label>
                          <label class="field">
                            <span>직원 근무자 · ${formatHours(getStaffScheduleHours(schedule))}시간</span>
                            <select class="select" data-staff-schedule-select="${schedule.id}">
                              ${activeStaffWorkers
                                .map(
                                  (employee) =>
                                    `<option value="${employee.id}" ${employee.id === schedule.staffId ? "selected" : ""}>${escapeHtml(employee.name)}</option>`,
                                )
                                .join("")}
                            </select>
                          </label>
                          <div class="button-row">
                            <button class="secondary-button" type="button" data-action="save-staff-schedule" data-id="${schedule.id}">저장</button>
                            <button class="danger-button" type="button" data-action="delete-staff-schedule" data-id="${schedule.id}">삭제</button>
                          </div>
                        </div>
                      </div>
                    `,
                  )
                  .join("")}</div>`
            : `<div class="empty-state">선택한 날짜의 근무가 없습니다.</div>`
        }
      </div>
    `;
  }

  function renderHolidayAdmin() {
    const today = getKoreaDateString();
    const currentYear = Number(today.slice(0, 4));
    const viewedYear = Number(monthCursor.slice(0, 4));
    const checkYears = new Set([currentYear, viewedYear]);
    if (today.slice(5) >= "10-01") checkYears.add(currentYear + 1);
    const missingYears = [...checkYears].filter((year) => year >= currentYear && !db.holidays.some((holiday) => holiday.date.startsWith(`${year}-`))).sort();
    const monthHolidays = db.holidays
      .filter((holiday) => holiday.date.startsWith(monthCursor))
      .sort((a, b) => a.date.localeCompare(b.date));
    return `
      <div class="panel">
        <h2>한국 공휴일 관리</h2>
        ${missingYears.map((year) => `<div class="notice" role="status">${year}년 공휴일이 등록되지 않았습니다. 공휴일 시급 계산을 위해 등록해 주세요.</div>`).join("")}
        <form class="form-grid" data-form="holiday-add">
          <label class="field">
            <span>날짜</span>
            <input class="input" name="date" type="date" value="${adminSelectedDate}" required />
          </label>
          <label class="field">
            <span>공휴일명</span>
            <input class="input" name="name" required />
          </label>
          <label class="field">
            <span>데이터 출처</span>
            <select class="select" name="source">
              <option value="manual">관리자 입력</option>
            </select>
          </label>
          <button class="primary-button" type="submit">공휴일 추가</button>
        </form>
        <h3>${monthCursor} 공휴일</h3>
        ${
          monthHolidays.length
            ? `<div class="list">${monthHolidays.map(renderHolidayItem).join("")}</div>`
            : `<div class="empty-state">이 달에 등록된 공휴일이 없습니다. 일요일은 자동으로 빨간색 표시됩니다.</div>`
        }
        <p class="item-meta">매일 공식 특일 정보 API로 이번 달과 다음 달의 추가 공휴일을 확인합니다. 매년 10월부터 다음 해 공식 월력자료를 반영하며, 관리자가 직접 등록한 공휴일도 유지됩니다.</p>
      </div>
    `;
  }

  function renderHolidayItem(holiday) {
    return `
      <div class="list-item" data-holiday-row="${holiday.id}">
        <div class="form-grid">
          <label class="field">
            <span>날짜</span>
            <input class="input" name="date" type="date" value="${holiday.date}" />
          </label>
          <label class="field">
            <span>이름</span>
            <input class="input" name="name" value="${escapeAttr(holiday.name)}" />
          </label>
          <label class="field">
            <span>출처</span>
            <select class="select" name="source">
              ${holiday.source && holiday.source !== "manual" ? `<option value="${escapeAttr(holiday.source)}" selected>${escapeHtml(HOLIDAY_SOURCES[holiday.source] || holiday.source)} (기존)</option>` : ""}
              <option value="manual">관리자 입력</option>
            </select>
          </label>
          <div class="button-row">
            <button class="secondary-button" type="button" data-action="save-holiday" data-id="${holiday.id}">저장</button>
            <button class="danger-button" type="button" data-action="delete-holiday" data-id="${holiday.id}">삭제</button>
          </div>
        </div>
      </div>
    `;
  }

  function renderAuditPanel() {
    const logs = db.auditLogs.slice().sort(sortRecent).slice(0, 8);
    const requests = db.swapRequests.filter((request) => !isRequestScheduleDeleted(request)).sort(sortRecent).slice(0, 5);
    return `
      <div class="panel">
        <h2>관리 기록</h2>
        <h3>근무 변경 내역</h3>
        ${
          requests.length
            ? `<div class="list">${requests.map((request) => renderRequestCard(request, getCurrentUser(), false, true)).join("")}</div>`
            : `<div class="empty-state">등록된 근무 변경 요청이 없습니다.</div>`
        }
        <h3>최근 변경</h3>
        ${
          logs.length
            ? `<div class="list">${logs
                .map(
                  (log) => `
                    <div class="list-item dim">
                      <div class="item-title">${escapeHtml(log.message)}</div>
                      ${log.detail ? `<div class="audit-detail">${escapeHtml(log.detail).replace(/\n/g, "<br />")}</div>` : ""}
                      <div class="item-meta">${formatDateTime(log.createdAt)}</div>
                    </div>
                  `,
                )
                .join("")}</div>`
            : `<div class="empty-state">최근 변경 기록이 없습니다.</div>`
        }
      </div>
    `;
  }

  function handleSubmit(event) {
    const form = event.target.closest("form");
    if (!form || !app.contains(form)) return;
    const formType = form.dataset.form;
    if (!formType) return;
    event.preventDefault();
    const formData = new FormData(form);
    const data = Object.fromEntries(formData.entries());
    data.workPatterns = readWorkPatternsFromFormData(formData);
    if (formType === "login") return login(data);
    const user = getCurrentUser();
    if (!user) return;
    if (user.viewOnly) return showToast("옵저버는 조회 전용입니다.");
    if (formType === "password-setup") return setupPassword(data, user);
    if (formType === "coverage-request") return sendSecureAction("coverage-request", data);
    if (formType === "swap-request") return sendSecureAction("swap-request", data);
    if (formType === "handoff-request") return sendSecureAction("handoff-request", data);
    if (formType === "overseas-add") return sendSecureAction("overseas-add", data);
    if (formType === "leave-add") return sendSecureAction("leave-add", data);
    if (user.role !== "admin") return showToast("관리자만 처리할 수 있습니다.");
    if (formType === "admin-swap" || formType === "admin-handoff") return adminWorkChange(data,user,formType === "admin-handoff");
    if (formType === "employee-add") return addEmployee(data, user);
    if (formType === "schedule-add") return addSchedule(data, user);
    if (formType === "holiday-add") return addHoliday(data, user);
  }

  function handleClick(event) {
    const tabButton = event.target.closest("[data-tab]");
    if (tabButton && app.contains(tabButton)) {
      currentTab = tabButton.dataset.tab;
      if (currentTab === "calendar") {
        monthCursor = getKoreaMonthKey();
        adminSelectedDate = getKoreaDateString();
        requestTodayFocus();
      }
      // 관리자가 '근무 변경 관리' 탭을 열면 그동안의 변경을 확인한 것으로 보고 알림을 초기화한다.
      if (currentTab === "swap" && getCurrentUser()?.role === "admin") {
        markAdminChangesSeen();
      }
      render();
      return;
    }
    const actionButton = event.target.closest("[data-action]");
    if (!actionButton || !app.contains(actionButton)) return;
    const action = actionButton.dataset.action;
    const id = actionButton.dataset.id;
    const user = getCurrentUser();
    if (action === "logout") {
      signOutSecure();
      currentTab = "calendar";
      render();
      return;
    }
    if (action === "month-prev") {
      monthCursor = shiftMonth(monthCursor, -1);
      adminSelectedDate = `${monthCursor}-01`;
      if (monthCursor === getKoreaMonthKey()) requestTodayFocus();
      render();
      return;
    }
    if (action === "month-next") {
      const monthLimit = getUserViewMonthLimit(user);
      if (monthLimit && shiftMonth(monthCursor, 1) > monthLimit) return showToast(getMonthLimitMessage(user));
      monthCursor = shiftMonth(monthCursor, 1);
      adminSelectedDate = `${monthCursor}-01`;
      if (monthCursor === getKoreaMonthKey()) requestTodayFocus();
      render();
      return;
    }
    if (action === "month-today") {
      monthCursor = getKoreaMonthKey();
      adminSelectedDate = getKoreaDateString();
      requestTodayFocus();
      render();
      return;
    }
    if (!user) return;
    if (user.viewOnly) return showToast("옵저버는 조회 전용입니다.");
    if (action === "issue-share") return issueSecureShare(id, actionButton.dataset.scope);
    if (action === "revoke-widgets") return revokeWidgets(id);
    if (action === "copy-share" && shareNotice) return navigator.clipboard?.writeText(shareNotice.url).then(() => showToast("주소를 복사했습니다.")).catch(() => showToast("주소를 직접 복사해주세요."));
    if (action === "approve-request") return sendSecureAction("approve-request", { id });
    if (action === "reject-request") return sendSecureAction("reject-request", { id });
    if (action === "cancel-request") return sendSecureAction("cancel-request", { id });
    if (action === "delete-overseas") return sendSecureAction("delete-overseas", { id });
    if (action === "delete-leave") return sendSecureAction("delete-leave", { date: actionButton.dataset.date });
    if (user.role !== "admin") return showToast("관리자만 처리할 수 있습니다.");
    if (action === "create-month") {
      ensureMonthData(monthCursor, db, true, { preserveExisting: true });
      render();
      return;
    }
    if (action === "toggle-resigned") { showResignedEmployees = !showResignedEmployees; render(); return; }
    if (action === "select-employee") {
      selectedEmployeeId = id;
      render();
      return;
    }
    if (action === "reset-password") return resetEmployeePassword(id, user);
    if (action === "adjust-salary") return adjustSalary(id, user);
    if (action === "save-employee") return saveEmployee(id, user);
    if (action === "admin-add-leave") return adminAddEmployeeLeaveDate(id, user);
    if (action === "admin-delete-leave") return adminDeleteEmployeeLeaveDate(id, actionButton.dataset.date, user);
    if (action === "save-schedule") return saveSchedule(id, user);
    if (action === "delete-schedule") return deleteSchedule(id, user);
    if (action === "save-staff-schedule") return saveStaffSchedule(id, user);
    if (action === "delete-staff-schedule") return deleteStaffSchedule(id, user);
    if (action === "save-holiday") return saveHoliday(id, user);
    if (action === "delete-holiday") return deleteHoliday(id, user);
  }

  function handleChange(event) {
    if (!app.contains(event.target)) return;
    if (getCurrentUser()?.viewOnly) return; // 옵저버는 조회 전용: 폼 상태 변경도 막는다.
    if (event.target.matches("[data-admin-work-date]")) { event.target.closest("form").elements[event.target.dataset.adminWorkDate].innerHTML = adminAssignmentOptions(event.target.value); return; }
    if (event.target.matches("input,select,textarea")) event.target.dataset.unsavedInput = "true";
    if (event.target.matches('[name="roleKind"]')) {
      syncRoleKindFields(event.target.closest("[data-role-kind]"));
      return;
    }
    if (event.target.matches('form[data-form="schedule-add"] select[name="shiftType"]')) {
      syncScheduleKindFields(event.target.closest("[data-schedule-kind]"));
      return;
    }
    if (event.target.matches('form[data-form="swap-request"] select[name="ownScheduleId"]')) {
      // 내 근무일 선택을 기억(상대 변경으로 화면이 다시 그려져도 유지)
      selectedSwapOwnScheduleId = event.target.value;
      return;
    }
    if (event.target.matches('form[data-form="swap-request"] select[name="targetEmployeeId"]')) {
      // 상대를 바꾸기 전에, 현재 선택된 내 근무일을 먼저 보존한다.
      const ownSelect = event.target.closest("form")?.querySelector('select[name="ownScheduleId"]');
      if (ownSelect && ownSelect.value) selectedSwapOwnScheduleId = ownSelect.value;
      selectedSwapTargetEmployeeId = event.target.value;
      render();
      return;
    }
    if (event.target.matches("[data-schedule-shift]")) {
      const id = event.target.dataset.scheduleShift;
      const range = getDefaultTimeRange(event.target.value);
      const start = app.querySelector(`[data-schedule-start="${cssEscape(id)}"]`);
      const end = app.querySelector(`[data-schedule-end="${cssEscape(id)}"]`);
      if (start) start.value = String(range.start);
      if (end) end.value = String(range.end);
      return;
    }
    if (event.target.matches('[name="adminWorkDate"]')) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(event.target.value || "")) return;
      adminSelectedDate = event.target.value;
      monthCursor = event.target.value.slice(0, 7);
      render();
      return;
    }
    if (event.target.matches('form[data-form="schedule-add"] input[name="date"]')) {
      adminSelectedDate = event.target.value;
      monthCursor = event.target.value.slice(0, 7);
      render();
    }
    if (event.target.matches('form[data-form="holiday-add"] input[name="date"]')) {
      adminSelectedDate = event.target.value;
      monthCursor = event.target.value.slice(0, 7);
      render();
    }
  }



  function createSwapRequest(data, user) {
    if (["staff1", "staff2"].includes(employeeCategory(user))) {
      return showToast("직원 계정은 휴무 요청만 사용할 수 있습니다.");
    }
    const ownSchedule = getSwapAssignment(data.ownScheduleId);
    const targetSchedule = getSwapAssignment(data.targetScheduleId);
    if (targetSchedule && data.targetEmployeeId && targetSchedule.personId !== data.targetEmployeeId) return showToast("선택한 상대의 근무일을 다시 선택해주세요.");
    if (!ownSchedule || !targetSchedule) return showToast("선택한 근무를 찾을 수 없습니다.");
    if (!isWithinFutureSwapWindow(ownSchedule.date) || !isWithinFutureSwapWindow(targetSchedule.date)) return showToast("오늘부터 2개월 이내의 근무만 변경을 요청할 수 있습니다.");
    if (ownSchedule.personId !== user.id) return showToast("내 근무만 요청할 수 있습니다.");
    if (targetSchedule.personId === user.id) return showToast("상대 근무를 선택해주세요.");
    const target = getEmployee(targetSchedule.personId);
    if (!target || target.status !== "active") return showToast("재직중인 근무자와만 교체할 수 있습니다.");
    if (!canSwapEmployees(user, target)) return showToast("선택한 두 사람은 교체 가능한 조합이 아닙니다.");
    if (!isEmployeeAvailableForScheduleDate(user, targetSchedule.date)) return showToast(`${formatDate(targetSchedule.date)}은 내가 근무할 수 없는 날(마지막 근무일 이후·연차)입니다.`);
    if (!isEmployeeAvailableForScheduleDate(target, ownSchedule.date)) return showToast(`${target.name}님은 ${formatDate(ownSchedule.date)}에 근무할 수 없습니다(마지막 근무일 이후·연차).`);
    const duplicateMessage = getSwapDuplicateMessage(user.id, target.id, ownSchedule, targetSchedule);
    if (duplicateMessage) return showToast(duplicateMessage);
    if (hasPendingForSchedule(ownSchedule.ref) || hasPendingForSchedule(targetSchedule.ref)) {
      return showToast("이미 승인 대기 중인 근무는 선택할 수 없습니다.");
    }
    const request = {
      id: makeId("swap"),
      requesterId: user.id,
      targetId: target.id,
      requesterScheduleId: ownSchedule.ref,
      targetScheduleId: targetSchedule.ref,
      requesterAssignmentType: ownSchedule.type,
      targetAssignmentType: targetSchedule.type,
      requesterOriginalPharmacistId: ownSchedule.personId,
      targetOriginalPharmacistId: targetSchedule.personId,
      status: "pending",
      createdAt: nowIso(),
      approvedAt: "",
      rejectedAt: "",
      cancelledAt: "",
    };
    db.swapRequests.push(request);
    addAudit(user.id, `${user.name}님이 ${target.name}님에게 근무 변경을 요청했습니다.`);
    saveDb();
    showToast("근무 변경 요청을 보냈습니다.");
  }

  function createHandoffRequest(data, user) {
    if (!canHandoffEmployee(user)) return showToast("근무 넘기기는 관리자와 근무약사만 사용할 수 있습니다.");
    const ownSchedule = getSwapAssignment(data.ownScheduleId);
    if (!ownSchedule || ownSchedule.type !== "rx") return showToast("약사 근무만 넘길 수 있습니다.");
    if (!isWithinFutureSwapWindow(ownSchedule.date)) return showToast("오늘부터 2개월 이내의 근무만 넘길 수 있습니다.");
    if (ownSchedule.personId !== user.id) return showToast("내 근무만 넘길 수 있습니다.");
    if (hasPendingForSchedule(ownSchedule.ref)) return showToast("이미 승인 대기 중인 근무는 선택할 수 없습니다.");
    const target = getEmployee(data.targetEmployeeId);
    if (!target || target.id === user.id) return showToast("받을 근무자를 선택해주세요.");
    if (!canHandoffEmployee(target)) return showToast("관리자 또는 근무약사에게만 넘길 수 있습니다.");
    if (!isEmployeeAvailableForScheduleDate(target, ownSchedule.date)) return showToast("해당 날짜에 근무 가능한 사람에게만 넘길 수 있습니다.");
    const duplicateMessage = getHandoffDuplicateMessage(target.id, ownSchedule);
    if (duplicateMessage) return showToast(duplicateMessage);
    const request = {
      id: makeId("swap"),
      type: "handoff",
      requesterId: user.id,
      targetId: target.id,
      requesterScheduleId: ownSchedule.ref,
      targetScheduleId: "",
      requesterAssignmentType: ownSchedule.type,
      targetAssignmentType: "handoff",
      requesterOriginalPharmacistId: ownSchedule.personId,
      targetOriginalPharmacistId: target.id,
      status: "pending",
      createdAt: nowIso(),
      approvedAt: "",
      rejectedAt: "",
      cancelledAt: "",
    };
    db.swapRequests.push(request);
    addAudit(user.id, `${user.name}님이 ${target.name}님에게 근무 넘기기를 요청했습니다.`);
    saveDb();
    showToast("근무 넘기기 요청을 보냈습니다.");
  }

  function addOverseasSchedule(data, user) {
    if (!canManageOverseasSchedule(user)) return showToast("해외일정은 관리자와 근무약사만 등록할 수 있습니다.");
    const startDate = String(data.startDate || "");
    const endDate = String(data.endDate || startDate);
    if (!isDateString(startDate) || !isDateString(endDate)) return showToast("해외일정 시작일과 종료일을 선택해주세요.");
    if (endDate < startDate) return showToast("종료일은 시작일보다 빠를 수 없습니다.");
    db.overseasSchedules = normalizeOverseasSchedules(db.overseasSchedules);
    db.overseasSchedules.push({
      id: makeId("overseas"),
      employeeId: user.id,
      startDate,
      endDate,
      memo: String(data.memo || "").trim(),
      createdAt: nowIso(),
      updatedAt: nowIso(),
    });
    addAudit(user.id, `${user.name}님이 ${getOverseasRangeLabel({ startDate, endDate })} 해외일정을 등록했습니다.`);
    saveDb();
    showToast("해외일정을 등록했습니다.");
  }

  function deleteOverseasSchedule(id, user) {
    const schedule = db.overseasSchedules.find((item) => item.id === id);
    if (!schedule) return showToast("해외일정을 찾을 수 없습니다.");
    if (user.role !== "admin" && schedule.employeeId !== user.id) return showToast("본인 해외일정만 삭제할 수 있습니다.");
    const employee = getEmployee(schedule.employeeId);
    db.overseasSchedules = db.overseasSchedules.filter((item) => item.id !== id);
    addAudit(user.id, `${employee?.name || "직원"}님의 ${getOverseasRangeLabel(schedule)} 해외일정을 삭제했습니다.`);
    saveDb();
    showToast("해외일정을 삭제했습니다.");
  }

  function createCoverageRequest(data, user) {
    if (!["staff1", "staff2"].includes(employeeCategory(user))) return showToast("직원 계정에서만 휴무 요청을 보낼 수 있습니다.");
    const ownSchedule = getSwapAssignment(data.ownScheduleId);
    if (!ownSchedule || ownSchedule.type !== "staff") return showToast("직원 근무만 휴무 요청할 수 있습니다.");
    if (!isWithinFutureSwapWindow(ownSchedule.date)) return showToast("오늘부터 2개월 이내의 근무만 휴무를 요청할 수 있습니다.");
    if (ownSchedule.personId !== user.id) return showToast("내 근무만 휴무 요청할 수 있습니다.");
    if (hasPendingForSchedule(ownSchedule.ref)) return showToast("이미 승인 대기 중인 근무는 선택할 수 없습니다.");
    const admin = getPrimaryAdmin();
    if (!admin) return showToast("재직중인 관리자 계정을 찾을 수 없습니다.");
    const request = {
      id: makeId("swap"),
      type: "coverage",
      requesterId: user.id,
      targetId: admin.id,
      requesterScheduleId: ownSchedule.ref,
      targetScheduleId: "",
      requesterAssignmentType: "staff",
      targetAssignmentType: "adminCoverage",
      requesterOriginalPharmacistId: ownSchedule.personId,
      targetOriginalPharmacistId: admin.id,
      status: "pending",
      createdAt: nowIso(),
      approvedAt: "",
      rejectedAt: "",
      cancelledAt: "",
    };
    db.swapRequests.push(request);
    addAudit(user.id, `${user.name}님이 ${admin.name}님에게 휴무 요청을 보냈습니다.`);
    saveDb();
    showToast("관리자에게 휴무 요청을 보냈습니다.");
  }

  function approveRequest(id, user) {
    const request = db.swapRequests.find((item) => item.id === id);
    if (!request || request.status !== "pending") return showToast("처리할 수 없는 요청입니다.");
    if (user.role !== "admin" && request.targetId !== user.id) return showToast("상대방만 승인할 수 있습니다.");
    if (request.type === "leave") return approveLeaveRequest(request, user);
    if (isExpiredPendingWorkRequest(request)) return showToast("이미 지난 근무일은 승인할 수 없습니다. 관리자 메뉴에서 근무표를 수정해주세요.");
    const requesterSchedule = getSwapAssignment(request.requesterScheduleId);
    const targetSchedule = getSwapAssignment(request.targetScheduleId);
    const needsTargetSchedule = !["coverage", "handoff"].includes(request.type);
    if (!requesterSchedule || (needsTargetSchedule && !targetSchedule)) return showToast("스케줄이 삭제되어 승인할 수 없습니다.");
    if (
      requesterSchedule.personId !== request.requesterId ||
      (needsTargetSchedule && targetSchedule.personId !== request.targetId)
    ) {
      request.status = "rejected";
      request.rejectedAt = nowIso();
      addAudit(user.id, "스케줄이 변경된 근무 변경 요청을 자동 거절했습니다.");
      saveDb();
      return showToast("스케줄이 변경되어 요청을 거절 처리했습니다.");
    }
    if (request.type === "coverage") {
      const before = getSwapAssignment(request.requesterScheduleId);
      setAssignmentPerson(requesterSchedule.ref, request.targetId);
      const after = getSwapAssignment(request.requesterScheduleId);
      request.status = "approved";
      request.approvedAt = nowIso();
      addAudit(user.id, "관리자 대체 근무 요청을 승인했습니다.", describeAssignmentChanges([{ before, after }]));
      saveDb();
      return showToast("관리자가 직원포지션 근무자로 반영되었습니다.");
    }
    if (["handoff", "admin-handoff"].includes(request.type)) {
      const requester = getEmployee(request.requesterId);
      const target = getEmployee(request.targetId);
      if (!canHandoffEmployee(requester) || !canHandoffEmployee(target) || !isEmployeeAvailableForScheduleDate(target, requesterSchedule.date)) {
        request.status = "rejected";
        request.rejectedAt = nowIso();
        addAudit(user.id, "근무 넘기기 가능한 조합이 아니어서 요청을 자동 거절했습니다.");
        saveDb();
        return showToast("현재 넘기기 가능한 조합이 아니어서 요청을 거절 처리했습니다.");
      }
      const duplicateMessage = getHandoffDuplicateMessage(request.targetId, requesterSchedule);
      if (duplicateMessage) {
        request.status = "rejected";
        request.rejectedAt = nowIso();
        addAudit(user.id, "넘긴 뒤 같은 날짜 중복 배정이 생기는 요청을 자동 거절했습니다.");
        saveDb();
        return showToast("넘긴 뒤 같은 날짜 중복 배정이 생겨 요청을 거절 처리했습니다.");
      }
      const before = getSwapAssignment(request.requesterScheduleId);
      setAssignmentPerson(requesterSchedule.ref, request.targetId);
      const after = getSwapAssignment(request.requesterScheduleId);
      request.status = "approved";
      request.approvedAt = nowIso();
      addAudit(user.id, "근무 넘기기 요청을 승인했습니다.", describeAssignmentChanges([{ before, after }]));
      saveDb();
      return showToast("근무가 받을 근무자에게 넘어갔습니다.");
    }
    const requester = getEmployee(request.requesterId);
    const target = getEmployee(request.targetId);
    if (
      !canSwapEmployees(requester, target) ||
      !isEmployeeAvailableForScheduleDate(requester, targetSchedule.date) ||
      !isEmployeeAvailableForScheduleDate(target, requesterSchedule.date)
    ) {
      request.status = "rejected";
      request.rejectedAt = nowIso();
      addAudit(user.id, "교체 가능한 조합이 아니어서 요청을 자동 거절했습니다.");
      saveDb();
      return showToast("현재 교체 가능한 조합이 아니어서 요청을 거절 처리했습니다.");
    }
    const duplicateMessage = getSwapDuplicateMessage(request.requesterId, request.targetId, requesterSchedule, targetSchedule);
    if (duplicateMessage) {
      request.status = "rejected";
      request.rejectedAt = nowIso();
      addAudit(user.id, "교체 후 같은 날짜 중복 배정이 생기는 요청을 자동 거절했습니다.");
      saveDb();
      return showToast("교체 후 같은 날짜 중복 배정이 생겨 요청을 거절 처리했습니다.");
    }
    const requesterBefore = getSwapAssignment(request.requesterScheduleId);
    const targetBefore = getSwapAssignment(request.targetScheduleId);
    setAssignmentPerson(requesterSchedule.ref, request.targetId);
    setAssignmentPerson(targetSchedule.ref, request.requesterId);
    const requesterAfter = getSwapAssignment(request.requesterScheduleId);
    const targetAfter = getSwapAssignment(request.targetScheduleId);
    request.status = "approved";
    request.approvedAt = nowIso();
    addAudit(
      user.id,
      "근무 변경 요청을 승인했습니다.",
      describeAssignmentChanges([
        { before: requesterBefore, after: requesterAfter },
        { before: targetBefore, after: targetAfter },
      ]),
    );
    saveDb();
    showToast("근무 변경이 승인되어 스케줄에 반영되었습니다.");
  }

  function rejectRequest(id, user) {
    const request = db.swapRequests.find((item) => item.id === id);
    if (!request || request.status !== "pending") return showToast("처리할 수 없는 요청입니다.");
    if (user.role !== "admin" && request.targetId !== user.id) return showToast("상대방만 거절할 수 있습니다.");
    if (isExpiredPendingWorkRequest(request)) return showToast("근무일이 지난 요청은 요청자가 취소할 수 있습니다.");
    request.status = "rejected";
    request.rejectedAt = nowIso();
    addAudit(user.id, request.type === "leave" ? "연차 승인 요청을 거절했습니다." : "근무 변경 요청을 거절했습니다.");
    saveDb();
    showToast(request.type === "leave" ? "연차 요청을 거절했습니다." : "근무 변경 요청을 거절했습니다.");
  }

  // 근무약사 당사자가 '승인완료'된 교환·넘기기를 본인이 취소할 수 있는지.
  // - 교환(swap)·넘기기(handoff)만 (연차·직원대체는 관리자 전용 유지)
  // - 아직 지나지 않은 근무만 (지난 근무는 되돌리지 않음)
  function canPartyCancelApprovedRequest(request, user) {
    if (!request || !user) return false;
    if (request.status !== "approved") return false;
    if (!["swap", "handoff"].includes(request.type)) return false;
    if (request.requesterId !== user.id && request.targetId !== user.id) return false;
    const dates = [
      getSwapAssignment(request.requesterScheduleId)?.date,
      getSwapAssignment(request.targetScheduleId)?.date,
    ].filter(Boolean);
    const today = getKoreaDateString();
    return dates.length > 0 && dates.every((date) => date >= today);
  }

  // 승인완료된 교환·넘기기·대체를 되돌릴 수 없는 경우를 알려준다(빈 문자열이면 취소 가능).
  //  - 그 근무가 승인 뒤 또 다른 사람에게 넘어갔으면(체인) 되돌리면 그 사람 근무를 모르게 덮어쓰므로 막는다.
  //  - 되돌려 받을 사람이 그날 근무할 수 없으면(퇴사·연차) 막는다.
  function getApprovedCancelBlockReason(request) {
    const isOneWayTransfer = request.type === "coverage" || ["handoff", "admin-handoff"].includes(request.type);
    const requesterSchedule = getSwapAssignment(request.requesterScheduleId);
    const targetSchedule = isOneWayTransfer ? null : getSwapAssignment(request.targetScheduleId);
    if (!requesterSchedule || (!isOneWayTransfer && !targetSchedule)) return "";
    if (requesterSchedule.personId !== request.targetId || (targetSchedule && targetSchedule.personId !== request.requesterId)) {
      return "이 근무는 그 뒤에 다시 변경되어 되돌릴 수 없습니다.";
    }
    const requesterOriginal = getEmployee(request.requesterOriginalPharmacistId || request.requesterId);
    if (!isEmployeeAvailableForScheduleDate(requesterOriginal, requesterSchedule.date)) {
      return `${requesterOriginal?.name || "원래 근무자"}님이 ${formatDate(requesterSchedule.date)}에 근무할 수 없어 되돌릴 수 없습니다.`;
    }
    if (targetSchedule) {
      const targetOriginal = getEmployee(request.targetOriginalPharmacistId || request.targetId);
      if (!isEmployeeAvailableForScheduleDate(targetOriginal, targetSchedule.date)) {
        return `${targetOriginal?.name || "원래 근무자"}님이 ${formatDate(targetSchedule.date)}에 근무할 수 없어 되돌릴 수 없습니다.`;
      }
    }
    return "";
  }

  function cancelRequest(id, user) {
    const request = db.swapRequests.find((item) => item.id === id);
    if (!request || !["pending", "approved"].includes(request.status)) return showToast("취소할 수 없는 요청입니다.");
    const isRequesterPendingCancel = request.status === "pending" && request.requesterId === user.id;
    const isAdminCancel = user.role === "admin";
    const isPartyApprovedCancel = canPartyCancelApprovedRequest(request, user);
    if (!isRequesterPendingCancel && !isPartyApprovedCancel && !isAdminCancel) {
      return showToast("요청자 본인 또는 관리자만 취소할 수 있습니다.");
    }
    if (request.status === "approved" && !isAdminCancel && !isPartyApprovedCancel) {
      return showToast("승인완료된 요청은 관리자만 취소할 수 있습니다.");
    }
    if (request.status === "approved" && request.type !== "leave") {
      const blockReason = getApprovedCancelBlockReason(request);
      if (blockReason) return showToast(blockReason);
    }
    let detail = "";
    if (request.status === "approved") {
      if (request.type === "leave") {
        const requester = getEmployee(request.requesterId);
        if (requester) requester.leaveDates = (requester.leaveDates || []).filter((date) => date !== request.leaveDate);
      } else {
        const isOneWayTransfer = request.type === "coverage" || ["handoff", "admin-handoff"].includes(request.type);
        const requesterBefore = getSwapAssignment(request.requesterScheduleId);
        const targetBefore = isOneWayTransfer ? null : getSwapAssignment(request.targetScheduleId);
        setAssignmentPerson(request.requesterScheduleId, request.requesterOriginalPharmacistId);
        if (!isOneWayTransfer) setAssignmentPerson(request.targetScheduleId, request.targetOriginalPharmacistId);
        const requesterAfter = getSwapAssignment(request.requesterScheduleId);
        const targetAfter = isOneWayTransfer ? null : getSwapAssignment(request.targetScheduleId);
        detail = describeAssignmentChanges(
          [
            { before: requesterBefore, after: requesterAfter },
            isOneWayTransfer ? null : { before: targetBefore, after: targetAfter },
          ].filter(Boolean),
        );
      }
    }
    request.status = "cancelled";
    request.cancelledAt = nowIso();
    addAudit(
      user.id,
      isAdminCancel
        ? request.type === "leave"
          ? "관리자가 연차 요청을 취소했습니다."
          : "관리자가 근무 변경 요청을 취소했습니다."
        : `${user.name}님이 본인 요청을 취소했습니다.`,
      detail,
    );
    saveDb();
    showToast("요청을 취소했습니다.");
  }

  function approveLeaveRequest(request, user) {
    const requester = getEmployee(request.requesterId);
    if (!requester || employeeCategory(requester) !== "staff1") {
      request.status = "rejected";
      request.rejectedAt = nowIso();
      saveDb();
      return showToast("연차 요청자를 확인할 수 없어 거절 처리했습니다.");
    }
    requester.leaveDates = Array.isArray(requester.leaveDates) ? requester.leaveDates : [];
    if (!requester.leaveDates.includes(request.leaveDate)) {
      if (getLeaveDatesInCurrentPeriod(requester).length >= Number(requester.leaveAllowance || 0)) {
        request.status = "rejected";
        request.rejectedAt = nowIso();
        saveDb();
        return showToast("제공 연차를 초과해 거절 처리했습니다.");
      }
      requester.leaveDates.push(request.leaveDate);
      requester.leaveDates.sort();
    }
    request.status = "approved";
    request.approvedAt = nowIso();
    addAudit(user.id, `${requester.name}님 ${formatFullDate(request.leaveDate)} 연차 요청을 승인했습니다.`);
    saveDb();
    showToast("연차 요청을 승인했습니다.");
  }

  function addLeaveDate(data, user) {
    if (employeeCategory(user) !== "staff1") return showToast("직원1 계정에서만 연차를 등록할 수 있습니다.");
    const leaveDate = data.leaveDate;
    if (!leaveDate) return showToast("연차 사용 날짜를 선택해주세요.");
    const leavePeriodStart = getLeavePeriodStart(user);
    if (leavePeriodStart && leaveDate < leavePeriodStart) {
      return showToast("현재 연차 기준일 이후 날짜만 요청할 수 있습니다.");
    }
    user.leaveDates = Array.isArray(user.leaveDates) ? user.leaveDates : [];
    if (user.leaveDates.includes(leaveDate)) return showToast("이미 등록된 연차 날짜입니다.");
    if (getLeaveRequests(user.id, "pending", leavePeriodStart).some((request) => request.leaveDate === leaveDate)) {
      return showToast("이미 승인 대기 중인 연차 날짜입니다.");
    }
    if (getLeaveDatesInCurrentPeriod(user).length + getLeaveRequests(user.id, "pending", leavePeriodStart).length >= Number(user.leaveAllowance || 0)) {
      return showToast("제공 연차를 모두 사용했습니다.");
    }
    const admin = getPrimaryAdmin();
    if (!admin) return showToast("재직중인 관리자 계정을 찾을 수 없습니다.");
    db.swapRequests.push({
      id: makeId("leave"),
      type: "leave",
      requesterId: user.id,
      targetId: admin.id,
      requesterScheduleId: "",
      targetScheduleId: "",
      leaveDate,
      status: "pending",
      createdAt: nowIso(),
      approvedAt: "",
      rejectedAt: "",
      cancelledAt: "",
    });
    addAudit(user.id, `${user.name}님이 ${formatFullDate(leaveDate)} 연차 승인을 요청했습니다.`);
    saveDb();
    showToast("연차 승인 요청을 보냈습니다.");
  }

  function deleteLeaveDate(leaveDate, user) {
    if (employeeCategory(user) !== "staff1") return showToast("직원1 계정에서만 연차를 삭제할 수 있습니다.");
    user.leaveDates = (user.leaveDates || []).filter((date) => date !== leaveDate);
    addAudit(user.id, `${user.name}님이 ${formatFullDate(leaveDate)} 연차를 삭제했습니다.`);
    saveDb();
    showToast("연차 사용일을 삭제했습니다.");
  }

  function adminAddEmployeeLeaveDate(id, user) {
    const employee = getEmployee(id);
    const input = app.querySelector(`[data-admin-leave-date="${cssEscape(id)}"]`);
    const leaveDate = input?.value || "";
    if (!employee || getEmployeeRoleKind(employee) !== "staff1") return showToast("직원1만 연차를 직접 관리할 수 있습니다.");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(leaveDate)) return showToast("연차 사용 날짜를 선택해주세요.");
    const leavePeriodStart = getLeavePeriodStart(employee);
    if (leavePeriodStart && leaveDate < leavePeriodStart) {
      return showToast("현재 연차 기준일 이후 날짜만 추가할 수 있습니다.");
    }
    employee.leaveDates = Array.isArray(employee.leaveDates) ? employee.leaveDates : [];
    if (employee.leaveDates.includes(leaveDate)) return showToast("이미 등록된 연차 날짜입니다.");
    employee.leaveDates.push(leaveDate);
    employee.leaveDates.sort();
    addAudit(user.id, `${employee.name}님 ${formatFullDate(leaveDate)} 연차를 관리자가 직접 추가했습니다.`);
    saveDb();
    showToast("연차 사용일을 추가했습니다.");
  }

  function adminDeleteEmployeeLeaveDate(id, leaveDate, user) {
    const employee = getEmployee(id);
    if (!employee || getEmployeeRoleKind(employee) !== "staff1") return showToast("직원1만 연차를 직접 관리할 수 있습니다.");
    employee.leaveDates = (employee.leaveDates || []).filter((date) => date !== leaveDate);
    addAudit(user.id, `${employee.name}님 ${formatFullDate(leaveDate)} 연차를 관리자가 직접 삭제했습니다.`);
    saveDb();
    showToast("연차 사용일을 삭제했습니다.");
  }

  function addEmployee(data, user) {
    const loginId = String(data.loginId || "").trim();
    if (db.employees.some((employee) => employee.loginId === loginId)) {
      return showToast("이미 사용 중인 로그인 아이디입니다.");
    }
    const roleKind = normalizeRoleKind(data.roleKind, "pharmacist");
    const roleInfo = roleKindToRoleInfo(roleKind);
    const temporaryPassword = "1111";
    const employee = {
      id: makeId("emp"),
      name: String(data.name || "").trim(),
      loginId,
      role: roleInfo.role,
      staffType: roleInfo.staffType,
      status: "active",
      mustChangePassword: true,
      salaryType: data.salaryType === "fixed" ? "fixed" : "hourly",
      weekdayHourlyRate: Number(data.weekdayHourlyRate || 0),
      weekendHourlyRate: Number(data.weekendHourlyRate || 0),
      monthlySalary: Number(data.monthlySalary || 0),
      salaryEffectiveDate: data.workStartDate || adminSelectedDate,
      salaryChanges: [],
      resignationDate: "",
      leaveAllowance: roleKind === "staff1" ? Number(data.leaveAllowance || 0) : 0,
      leaveDates: [],
      leaveCycleStartDate: roleKind === "staff1" ? data.workStartDate || data.hireDate || adminSelectedDate : "",
      hireDate: data.hireDate || data.workStartDate || adminSelectedDate,
      firstWorkStartDate: data.workStartDate || data.hireDate || adminSelectedDate,
      lastModifiedStartDate: data.workStartDate || adminSelectedDate,
      workStartDate: data.workStartDate || "",
      workPatterns: normalizeWorkPatterns(data.workPatterns),
    };
    employee.salaryChanges = normalizeSalaryChanges(employee);
    employee.workWeekdays = employee.workPatterns.map((pattern) => pattern.weekday);
    employee.workStartHour = employee.workPatterns[0]?.startHour ?? 10;
    employee.workEndHour = employee.workPatterns[0]?.endHour ?? (roleInfo.role === "staff" ? 8.5 : 8);
    db.employees.push(employee);
    pendingAccountChanges.push({ employeeId: employee.id, loginId, temporaryPassword });
    if (employee.workStartDate) ensureBaseMonthTemplates(employee.workStartDate.slice(0, 7), db);
    // 입사월뿐 아니라 이미 만들어진 모든 달에 새 직원 근무를 반영한다.
    // (예전엔 첫 달만 반영돼 그 뒤 달에는 새 직원 근무가 비어 있었다.)
    const result = applyEmployeePatternChange(employee);
    if (result.attempted && employee.workStartDate) {
      monthCursor = employee.workStartDate.slice(0, 7);
      adminSelectedDate = employee.workStartDate;
    }
    employee.firstWorkStartDate = minDate(employee.firstWorkStartDate, findFirstEmployeeWorkDate(employee.id), employee.workStartDate);
    selectedEmployeeId = employee.id;
    issuedPasswordNotice = `${employee.name} / ${temporaryPassword}`;
    addAudit(
      user.id,
      `${employee.name} 직원을 등록했습니다.`,
      result.attempted
        ? `근무표 자동 반영: ${formatDate(result.startDate)}부터 ${result.added}건 배치${result.skipped ? `, ${result.skipped}건 건너뜀` : ""}`
        : "",
    );
    saveDb();
    showToast(
      result.attempted
        ? `${employee.name}님 임시 비밀번호는 ${temporaryPassword}입니다. 근무 ${result.added}건을 배치했습니다.`
        : `${employee.name}님 임시 비밀번호는 ${temporaryPassword}입니다.`,
    );
  }

  function saveEmployee(id, user) {
    const row = app.querySelector(`[data-employee-row="${cssEscape(id)}"]`);
    const employee = getEmployee(id);
    if (!row || !employee) return showToast("직원을 찾을 수 없습니다.");
    const previousStatus = employee.status;
    const previousResignationDate = employee.resignationDate || "";
    const roleKind = normalizeRoleKind(getRowValue(row, "roleKind"), getEmployeeRoleKind(employee));
    const roleInfo = roleKindToRoleInfo(roleKind);
    const requestedStatus = getRowValue(row, "status");
    const resignationDate = getRowValue(row, "resignationDate");
    if (requestedStatus === "resigned" && !resignationDate) return showToast("마지막 근무일을 입력해주세요.");
    ensureSalaryBaseline(employee);
    employee.name = getRowValue(row, "name").trim();
    employee.hireDate = getRowValue(row, "hireDate") || employee.hireDate || employee.firstWorkStartDate || "";
    employee.role = roleInfo.role;
    employee.staffType = roleInfo.staffType;
    employee.salaryType = getRowValue(row, "salaryType") || "hourly";
    employee.weekdayHourlyRate = Number(getRowValue(row, "weekdayHourlyRate") || 0);
    employee.weekendHourlyRate = Number(getRowValue(row, "weekendHourlyRate") || 0);
    employee.monthlySalary = Number(getRowValue(row, "monthlySalary") || 0);
    const effectiveStartDate = getRowValue(row, "workStartDate") || adminSelectedDate;
    employee.salaryEffectiveDate = effectiveStartDate;
    upsertSalaryChange(employee, employee.salaryEffectiveDate);
    employee.resignationDate = resignationDate;
    employee.status = getEmployeeStatusAfterResignationSave(requestedStatus, resignationDate);
    // 시급 점검일(매년 MM-DD). 월을 '자동'으로 두면 저장값을 지워 코드 기본값/자동 기준으로 돌아간다.
    const reviewMonth = Number(getRowValue(row, "salaryReviewMonth") || 0);
    const reviewDay = Number(getRowValue(row, "salaryReviewDay") || 0);
    const previousReviewMonthDay = getSalaryReviewMonthDay(employee);
    const previousSavedMonthDay = employee.salaryReviewMonthDay || "";
    employee.salaryReviewMonthDay = reviewMonth && reviewDay ? `${pad(reviewMonth)}-${pad(reviewDay)}` : "";
    if (!employee.salaryReviewMonthDay) {
      employee.salaryReviewMonthDaySetAt = "";
    } else if (employee.salaryReviewMonthDay !== previousSavedMonthDay) {
      employee.salaryReviewMonthDaySetAt = getKoreaDateString(); // 이 날 이후의 시급 조정부터 점검일을 옮긴다
    }
    if (getSalaryReviewMonthDay(employee) !== previousReviewMonthDay) {
      const next = getSalaryReviewMonthDay(employee);
      addAudit(user.id, `${employee.name} 직원의 시급 점검일을 ${next ? `매년 ${Number(next.slice(0, 2))}월 ${Number(next.slice(3))}일` : "자동 기준"}으로 바꿨습니다.`);
    }
    employee.leaveAllowance = roleKind === "staff1" ? Number(getRowValue(row, "leaveAllowance") || 0) : 0;
    employee.leaveCycleStartDate =
      roleKind === "staff1" ? getRowValue(row, "leaveCycleStartDate") || employee.leaveCycleStartDate || effectiveStartDate : "";
    employee.workStartDate = effectiveStartDate;
    employee.lastModifiedStartDate = effectiveStartDate;
    const previousPatterns = normalizeWorkPatterns(employee); // 저장 직전 요일 근무(빠질 요일을 찾는 기준)
    employee.workPatterns = readWorkPatternsFromContainer(row);
    employee.workWeekdays = employee.workPatterns.map((pattern) => pattern.weekday);
    employee.workStartHour = employee.workPatterns[0]?.startHour ?? 10;
    employee.workEndHour = employee.workPatterns[0]?.endHour ?? (employee.role === "staff" ? 8.5 : 8);
    const patternResult =
      isEmployeeAccessActive(employee)
        ? applyEmployeePatternChange(employee, { skipPast: true, previousPatterns })
        : { attempted: false, added: 0, skipped: 0, removed: 0, updated: 0, startDate: employee.workStartDate };
    const resignationResult = applyEmployeeResignation(employee);

    employee.firstWorkStartDate = minDate(employee.firstWorkStartDate, findFirstEmployeeWorkDate(employee.id), effectiveStartDate) || effectiveStartDate;
    employee.hireDate = employee.hireDate || employee.firstWorkStartDate;
    addAudit(
      user.id,
      `${employee.name} 직원 정보를 저장했습니다.`,
      [
        `적용 시작일: ${formatFullDate(effectiveStartDate)}`,
        patternResult.attempted
          ? `변경 스케줄 반영: ${formatDate(patternResult.startDate)}부터 ${patternResult.added}건 배치${patternResult.removed ? `, ${patternResult.removed}건 제외` : ""}${patternResult.updated ? `, ${patternResult.updated}건 시간 변경` : ""}${patternResult.skipped ? `, ${patternResult.skipped}건 건너뜀` : ""}`
          : "",
        resignationResult.removed
          ? `퇴사일 이후 근무 제거: ${formatDate(resignationResult.resignationDate)} 이후 ${resignationResult.removed}건`
          : "",
      ]
        .filter(Boolean)
        .join("\n"),
    );
    if (previousResignationDate !== employee.resignationDate && employee.resignationDate) {
      addAudit(user.id, `${employee.name} 직원의 마지막 근무일을 ${formatFullDate(employee.resignationDate)}로 저장했습니다.`);
    }
    if (previousStatus === "active" && employee.status === "resigned") {
      addAudit(user.id, `${employee.name} 직원이 퇴사 상태로 변경되었습니다. 과거 기록은 보존됩니다.`);
    }
    saveDb();
    showToast("직원 정보를 저장했습니다.");
  }

  // 시급 조정: 근무표(변경된 것 포함)는 전혀 건드리지 않고, 정한 날짜부터 급여 계산만 바꾼다.
  function adjustSalary(id, user) {
    const row = app.querySelector(`[data-employee-row="${cssEscape(id)}"]`);
    const employee = getEmployee(id);
    if (!row || !employee) return showToast("직원을 찾을 수 없습니다.");
    const effectiveDate = getRowValue(row, "salaryAdjDate");
    if (!effectiveDate) return showToast("적용 시작일을 선택해 주세요.");
    ensureSalaryBaseline(employee);
    const config = {
      effectiveDate: normalizeEffectiveDate(effectiveDate),
      salaryType: employee.salaryType === "fixed" ? "fixed" : "hourly",
      weekdayHourlyRate: Number(getRowValue(row, "salaryAdjWeekday") || 0),
      weekendHourlyRate: Number(getRowValue(row, "salaryAdjWeekend") || 0),
      monthlySalary: Number(getRowValue(row, "salaryAdjMonthly") || 0),
    };
    // 같은 날짜 항목이 있으면 교체, 없으면 추가. (schedules는 절대 손대지 않음)
    const changes = normalizeSalaryChanges(employee).filter((change) => change.effectiveDate !== config.effectiveDate);
    changes.push(config);
    employee.salaryChanges = changes.sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate));
    // 이 조정이 가장 최근이면 화면 표시용 기준값도 맞춰 둔다.
    const latest = employee.salaryChanges[employee.salaryChanges.length - 1];
    if (latest.effectiveDate === config.effectiveDate) {
      employee.weekdayHourlyRate = config.weekdayHourlyRate;
      employee.weekendHourlyRate = config.weekendHourlyRate;
      employee.monthlySalary = config.monthlySalary;
      employee.salaryEffectiveDate = config.effectiveDate;
    }
    const amountText =
      config.salaryType === "fixed"
        ? `월급 ${formatWon(config.monthlySalary)}`
        : `평일 ${formatWon(config.weekdayHourlyRate)} / 주말 ${formatWon(config.weekendHourlyRate)}`;
    addAudit(user.id, `${employee.name} 시급을 조정했습니다(근무표 변경 없음).`, `${formatFullDate(config.effectiveDate)}부터 · ${amountText}`);
    saveDb();
    showToast(`${employee.name}님 시급을 ${formatDate(config.effectiveDate)}부터 적용했습니다.`);
  }


  function addSchedule(data, user) {
    if (data.shiftType === "staff") return addStaffSchedule(data, user);
    const target = getEmployee(data.pharmacistId);
    if (!target || !isEmployeeAccessActive(target) || !isEmployeeEmployedOnDate(target, data.date)) {
      return showToast("선택한 날짜에 재직중인 직원만 배정할 수 있습니다.");
    }
    if (isEmployeeOnLeave(target.id, data.date)) return showToast("연차 사용일에는 근무를 배정할 수 없습니다.");
    const sameDateSchedules = db.schedules.filter((schedule) => schedule.date === data.date);
    if (sameDateSchedules.some((schedule) => schedule.pharmacistId === data.pharmacistId)) {
      return showToast("같은 날짜에 같은 직원을 중복 배정할 수 없습니다.");
    }
    const sameShiftCount = sameDateSchedules.filter((schedule) => schedule.shiftType === data.shiftType).length;
    if (data.shiftType === "10pm" && sameShiftCount >= PATTERN_FILL_MAX_PER_SHIFT) {
      return showToast(`10-10은 하루 최대 ${PATTERN_FILL_MAX_PER_SHIFT}명까지 배정합니다.`);
    }
    if (data.shiftType === "8pm" && sameShiftCount >= PATTERN_FILL_MAX_PER_SHIFT) {
      return showToast(`10-8은 하루 최대 ${PATTERN_FILL_MAX_PER_SHIFT}명까지 배정합니다.`);
    }
    db.schedules.push({
      id: makeId("sch"),
      date: data.date,
      shiftType: data.shiftType,
      pharmacistId: data.pharmacistId,
      startHour: parseHourValue(data.startHour, getDefaultTimeRange(data.shiftType).start),
      endHour: parseHourValue(data.endHour, getDefaultTimeRange(data.shiftType).end),
      // 관리자가 손으로 넣은 근무 표시: 요일 근무 설정을 바꿔도 지워지거나 시간이 바뀌지 않게 보호
      changedAt: nowIso(),
      changedBy: user.id,
      changeType: "rx-manual-add",
    });
    adminSelectedDate = data.date;
    monthCursor = data.date.slice(0, 7);
    addAudit(user.id, `${formatDate(data.date)} ${SHIFT_META[data.shiftType].label} 근무를 추가했습니다.`);
    saveDb();
    showToast("근무를 추가했습니다.");
  }

  function addStaffSchedule(data, user) {
    const target = getEmployee(data.staffId);
    if (!target || !isEmployeeAccessActive(target) || !isEmployeeEmployedOnDate(target, data.date)) {
      return showToast("선택한 날짜에 재직중인 직원만 배정할 수 있습니다.");
    }
    if (!canWorkStaffPosition(target)) return showToast("직원근무는 관리자 또는 직원에게만 배정할 수 있습니다.");
    if (isEmployeeOnLeave(target.id, data.date)) return showToast("연차 사용일에는 근무를 배정할 수 없습니다.");
    const sameDateSchedules = db.staffSchedules.filter((schedule) => schedule.date === data.date);
    if (sameDateSchedules.some((schedule) => schedule.staffId === data.staffId)) {
      return showToast("같은 날짜에 같은 직원을 중복 배정할 수 없습니다.");
    }
    // 인원 카운트는 화면 표시와 동일하게 연차/퇴사로 실제 근무하지 않는 직원을 제외한다.
    const activeSameDateCount = sameDateSchedules.filter((schedule) =>
      isEmployeeAvailableForScheduleDate(getEmployee(schedule.staffId), schedule.date),
    ).length;
    if (activeSameDateCount >= PATTERN_FILL_MAX_PER_SHIFT) {
      return showToast(`직원근무는 하루 최대 ${PATTERN_FILL_MAX_PER_SHIFT}명까지 배정합니다.`);
    }
    db.staffSchedules.push({
      id: makeId("staff"),
      date: data.date,
      staffId: data.staffId,
      startHour: parseHourValue(data.startHour, getDefaultTimeRange("staff").start),
      endHour: parseHourValue(data.endHour, getDefaultTimeRange("staff").end),
      hours: getHoursFromRange(
        parseHourValue(data.startHour, getDefaultTimeRange("staff").start),
        parseHourValue(data.endHour, getDefaultTimeRange("staff").end),
      ),
      // 관리자가 손으로 넣은 근무 표시: 요일 근무 설정을 바꿔도 지워지거나 시간이 바뀌지 않게 보호
      changedAt: nowIso(),
      changedBy: user.id,
      changeType: "staff-manual-add",
    });
    adminSelectedDate = data.date;
    monthCursor = data.date.slice(0, 7);
    addAudit(user.id, `${formatDate(data.date)} ${STAFF_SHIFT_META.label} 근무를 추가했습니다.`);
    saveDb();
    showToast("직원근무를 추가했습니다.");
  }

  function saveSchedule(id, user) {
    const schedule = getSchedule(id);
    const select = app.querySelector(`[data-schedule-select="${cssEscape(id)}"]`);
    const shiftSelect = app.querySelector(`[data-schedule-shift="${cssEscape(id)}"]`);
    const startSelect = app.querySelector(`[data-schedule-start="${cssEscape(id)}"]`);
    const endSelect = app.querySelector(`[data-schedule-end="${cssEscape(id)}"]`);
    if (!schedule || !select) return showToast("근무를 찾을 수 없습니다.");
    const target = getEmployee(select.value);
    if (!target || !isEmployeeAccessActive(target) || !isEmployeeEmployedOnDate(target, schedule.date)) {
      return showToast("선택한 날짜에 재직중인 직원만 배정할 수 있습니다.");
    }
    if (isEmployeeOnLeave(target.id, schedule.date)) return showToast("연차 사용일에는 근무를 배정할 수 없습니다.");
    const nextShiftType = shiftSelect?.value || schedule.shiftType;
    const duplicate = db.schedules.some(
      (item) => item.id !== id && item.date === schedule.date && item.pharmacistId === select.value,
    );
    if (duplicate) return showToast("같은 날짜에 같은 직원을 중복 배정할 수 없습니다.");
    const sameShiftCount = db.schedules.filter((item) => item.id !== id && item.date === schedule.date && item.shiftType === nextShiftType).length;
    if (nextShiftType === "10pm" && sameShiftCount >= PATTERN_FILL_MAX_PER_SHIFT) return showToast(`10-10은 하루 최대 ${PATTERN_FILL_MAX_PER_SHIFT}명까지 배정합니다.`);
    if (nextShiftType === "8pm" && sameShiftCount >= PATTERN_FILL_MAX_PER_SHIFT) return showToast(`10-8은 하루 최대 ${PATTERN_FILL_MAX_PER_SHIFT}명까지 배정합니다.`);
    const before = snapshotRxSchedule(schedule);
    const defaults = getDefaultTimeRange(nextShiftType);
    schedule.shiftType = nextShiftType;
    schedule.pharmacistId = select.value;
    schedule.startHour = parseHourValue(startSelect?.value, defaults.start);
    schedule.endHour = parseHourValue(endSelect?.value, defaults.end);
    // 예외: 평일 근무라도 주말 시급으로 계산(관리자가 체크). 체크 해제하면 표시를 지운다.
    const weekendPayBox = app.querySelector(`[data-schedule-weekend-pay="${cssEscape(id)}"]`);
    if (weekendPayBox) {
      if (weekendPayBox.checked) schedule.payAsWeekend = true;
      else delete schedule.payAsWeekend;
    }
    const after = snapshotRxSchedule(schedule);
    if (isScheduleSnapshotChanged(before, after)) markManualScheduleChange(schedule, "rx", before, user.id);
    addAudit(
      user.id,
      `${formatDate(schedule.date)} 근무를 수정했습니다.`,
      describeScheduleChange(before, after, "rx"),
    );
    saveDb();
    showToast("근무자를 저장했습니다.");
  }

  function deleteSchedule(id, user) {
    const schedule = getSchedule(id);
    if (!schedule) return showToast("근무를 찾을 수 없습니다.");
    db.schedules = db.schedules.filter((item) => item.id !== id);
    rememberDeletedSeed("schedules", id);
    addAudit(user.id, `${formatDate(schedule.date)} ${SHIFT_META[schedule.shiftType].label} 근무를 삭제했습니다.`);
    saveDb();
    showToast("근무를 삭제했습니다.");
  }

  function saveStaffSchedule(id, user) {
    const schedule = getStaffSchedule(id);
    const select = app.querySelector(`[data-staff-schedule-select="${cssEscape(id)}"]`);
    const startSelect = app.querySelector(`[data-staff-schedule-start="${cssEscape(id)}"]`);
    const endSelect = app.querySelector(`[data-staff-schedule-end="${cssEscape(id)}"]`);
    if (!schedule || !select) return showToast("직원근무를 찾을 수 없습니다.");
    const target = getEmployee(select.value);
    if (!target || !isEmployeeAccessActive(target) || !isEmployeeEmployedOnDate(target, schedule.date)) {
      return showToast("선택한 날짜에 재직중인 직원만 배정할 수 있습니다.");
    }
    if (!canWorkStaffPosition(target)) return showToast("직원근무는 관리자 또는 직원에게만 배정할 수 있습니다.");
    if (isEmployeeOnLeave(target.id, schedule.date)) return showToast("연차 사용일에는 근무를 배정할 수 없습니다.");
    const duplicate = db.staffSchedules.some(
      (item) => item.id !== id && item.date === schedule.date && item.staffId === select.value,
    );
    if (duplicate) return showToast("같은 날짜에 같은 직원을 중복 배정할 수 없습니다.");
    const before = snapshotStaffSchedule(schedule);
    schedule.staffId = select.value;
    schedule.startHour = parseHourValue(startSelect?.value, getDefaultTimeRange("staff").start);
    schedule.endHour = parseHourValue(endSelect?.value, getDefaultTimeRange("staff").end);
    schedule.hours = getStaffScheduleHours(schedule);
    const after = snapshotStaffSchedule(schedule);
    if (isScheduleSnapshotChanged(before, after)) markManualScheduleChange(schedule, "staff", before, user.id);
    addAudit(
      user.id,
      `${formatDate(schedule.date)} 직원 근무를 수정했습니다.`,
      describeScheduleChange(before, after, "staff"),
    );
    saveDb();
    showToast("직원근무자를 저장했습니다.");
  }

  function deleteStaffSchedule(id, user) {
    const schedule = getStaffSchedule(id);
    if (!schedule) return showToast("직원근무를 찾을 수 없습니다.");
    db.staffSchedules = db.staffSchedules.filter((item) => item.id !== id);
    rememberDeletedSeed("staffSchedules", id);
    addAudit(user.id, `${formatDate(schedule.date)} ${STAFF_SHIFT_META.label} 근무를 삭제했습니다.`);
    saveDb();
    showToast("직원근무를 삭제했습니다.");
  }

  function rememberDeletedSeed(collectionName, id) {
    const key = collectionName === "staffSchedules" ? "deletedStaffScheduleSeedIds" : "deletedScheduleSeedIds";
    db[key] = uniqueStrings([...(db[key] || []), id]);
  }

  function addHoliday(data, user) {
    const existing = db.holidays.find((holiday) => holiday.date === data.date && holiday.name === data.name);
    if (existing) return showToast("이미 등록된 공휴일입니다.");
    db.holidays.push({
      id: makeId("holiday"),
      date: data.date,
      name: String(data.name || "").trim(),
      source: "manual",
      externalId: "",
      updatedAt: nowIso(),
    });
    adminSelectedDate = data.date;
    monthCursor = data.date.slice(0, 7);
    addAudit(user.id, `${formatDate(data.date)} 공휴일을 추가했습니다.`);
    saveDb();
    showToast("공휴일을 추가했습니다.");
  }

  function saveHoliday(id, user) {
    const row = app.querySelector(`[data-holiday-row="${cssEscape(id)}"]`);
    const holiday = db.holidays.find((item) => item.id === id);
    if (!row || !holiday) return showToast("공휴일을 찾을 수 없습니다.");
    holiday.date = getRowValue(row, "date");
    holiday.name = getRowValue(row, "name").trim();
    const source = getRowValue(row, "source");
    if (source === "manual") holiday.source = "manual";
    holiday.updatedAt = nowIso();
    monthCursor = holiday.date.slice(0, 7);
    adminSelectedDate = holiday.date;
    addAudit(user.id, `${formatDate(holiday.date)} 공휴일 정보를 저장했습니다.`);
    saveDb();
    showToast("공휴일 정보를 저장했습니다.");
  }

  function deleteHoliday(id, user) {
    const holiday = db.holidays.find((item) => item.id === id);
    if (!holiday) return showToast("공휴일을 찾을 수 없습니다.");
    db.holidays = db.holidays.filter((item) => item.id !== id);
    addAudit(user.id, `${formatDate(holiday.date)} 공휴일을 삭제했습니다.`);
    saveDb();
    showToast("공휴일을 삭제했습니다.");
  }

  function addAudit(actorId, message, detail = "") {
    db.auditLogs.push({
      id: makeId("log"),
      actorId,
      message,
      detail,
      createdAt: nowIso(),
    });
  }

  function getCurrentUser() {
    if (!session?.userId) return null;
    if (session.userId === OBSERVER_USER.id) return OBSERVER_USER;
    return getEmployee(session.userId) || null;
  }

  function getEmployee(id) {
    return db.employees.find((employee) => employee.id === id);
  }

  function findFirstEmployeeWorkDate(employeeId, targetDb = db) {
    if (!employeeId || !targetDb) return "";
    const dates = [];
    (targetDb.schedules || []).forEach((schedule) => {
      if (schedule.pharmacistId === employeeId && schedule.date) dates.push(schedule.date);
    });
    (targetDb.staffSchedules || []).forEach((schedule) => {
      if (schedule.staffId === employeeId && schedule.date) dates.push(schedule.date);
    });
    return dates.sort()[0] || "";
  }

  function getEmployeeStatusAfterResignationSave(requestedStatus, resignationDate) {
    if (resignationDate) {
      return getKoreaDateString() > resignationDate ? "resigned" : "active";
    }
    return requestedStatus === "resigned" ? "resigned" : "active";
  }

  function isEmployeeAccessActive(employee) {
    return Boolean(employee) && employee.status === "active" && (!employee.resignationDate || getKoreaDateString() <= employee.resignationDate);
  }

  function isEmployeeEmployedOnDate(employee, date) {
    if (!employee || !date) return false;
    if (employee.resignationDate) return date <= employee.resignationDate;
    if (employee.status === "resigned") return date <= getKoreaDateString();
    return true;
  }

  function isEmployeeOnLeave(employeeId, date) {
    const employee = getEmployee(employeeId);
    return Boolean(employee && date && Array.isArray(employee.leaveDates) && employee.leaveDates.includes(date));
  }

  function isEmployeeAvailableForScheduleDate(employee, date) {
    return isEmployeeEmployedOnDate(employee, date) && !isEmployeeOnLeave(employee?.id, date);
  }

  function getEmployeeScheduleCutoff(employee) {
    if (!employee) return "";
    if (employee.resignationDate) return employee.resignationDate;
    return employee.status === "resigned" ? getKoreaDateString() : "";
  }

  function removeEmployeeSchedulesAfterDate(targetDb, employeeId, cutoffDate) {
    if (!cutoffDate) return 0;
    const beforeRx = targetDb.schedules.length;
    const beforeStaff = targetDb.staffSchedules.length;
    targetDb.schedules = targetDb.schedules.filter((schedule) => schedule.pharmacistId !== employeeId || schedule.date <= cutoffDate);
    targetDb.staffSchedules = targetDb.staffSchedules.filter((schedule) => schedule.staffId !== employeeId || schedule.date <= cutoffDate);
    return beforeRx - targetDb.schedules.length + beforeStaff - targetDb.staffSchedules.length;
  }

  function removeSchedulesAfterResignations(targetDb = db) {
    return targetDb.employees.reduce((removed, employee) => {
      return removed + removeEmployeeSchedulesAfterDate(targetDb, employee.id, getEmployeeScheduleCutoff(employee));
    }, 0);
  }

  function applyEmployeeResignation(employee) {
    const resignationDate = getEmployeeScheduleCutoff(employee);
    const removed = removeEmployeeSchedulesAfterDate(db, employee.id, resignationDate);
    return { resignationDate, removed };
  }

  function applyScheduledResignations(targetDb = db, shouldSave = true) {
    const today = getKoreaDateString();
    let changed = false;
    targetDb.employees.forEach((employee) => {
      if (employee.status === "active" && employee.resignationDate && today > employee.resignationDate) {
        employee.status = "resigned";
        const removed = removeEmployeeSchedulesAfterDate(targetDb, employee.id, employee.resignationDate);
        if (shouldSave) {
          targetDb.auditLogs.push({
            id: makeId("log"),
            actorId: "system",
            message: `${employee.name} 직원이 마지막 근무일 이후 퇴사 상태로 자동 변경되었습니다.`,
            detail: removed ? `${formatDate(employee.resignationDate)} 이후 근무 ${removed}건을 제외했습니다.` : "",
            createdAt: nowIso(),
          });
        }
        changed = true;
      }
    });
    const removed = removeSchedulesAfterResignations(targetDb);
    if (removed) changed = true;
    if (changed && shouldSave) saveDb(targetDb);
    return changed;
  }

  function getPrimaryAdmin() {
    return db.employees.find((employee) => employee.role === "admin" && isEmployeeAccessActive(employee)) || null;
  }

  function getSchedulableEmployees(date = adminSelectedDate) {
    return db.employees.filter((employee) => isEmployeeAccessActive(employee) && isEmployeeAvailableForScheduleDate(employee, date));
  }

  function getStaffSchedulableEmployees(date = adminSelectedDate) {
    return db.employees.filter((employee) => canWorkStaffPosition(employee) && isEmployeeAccessActive(employee) && isEmployeeAvailableForScheduleDate(employee, date));
  }

  function canWorkStaffPosition(employee) {
    return Boolean(employee) && (employee.role === "admin" || employee.role === "staff");
  }

  function getSchedule(id) {
    return db.schedules.find((schedule) => schedule.id === id);
  }

  function getStaffSchedule(id) {
    return db.staffSchedules.find((schedule) => schedule.id === id);
  }

  function monthDateOptions(selectedDate) {
    const [year, month] = monthCursor.split("-").map(Number);
    const days = getDaysInMonth(year, month);
    return Array.from({ length: days }, (_, index) => {
      const date = toDateString(year, month, index + 1);
      return `<option value="${date}" ${date === selectedDate ? "selected" : ""}>${formatDate(date)} 근무</option>`;
    }).join("");
  }

  function timeOptions(selectedValue) {
    const selected = normalizeHourValue(selectedValue);
    const values = [];
    for (let hour = 0; hour <= 12; hour += 0.5) values.push(hour);
    return values
      .map((value) => `<option value="${value}" ${value === selected ? "selected" : ""}>${formatHourValue(value)}</option>`)
      .join("");
  }

  function defaultWorkPatterns(weekdays, startHour, endHour) {
    return normalizeWorkWeekdays(weekdays).map((weekday) => ({ weekday, startHour, endHour }));
  }


  function workPatternEditor(patterns = []) {
    const patternMap = new Map(normalizeWorkPatterns(patterns).map((pattern) => [pattern.weekday, pattern]));
    const labels = ["일", "월", "화", "수", "목", "금", "토"];
    return `
      <div class="work-pattern-editor">
        ${labels
          .map(
            (label, weekday) => {
              const pattern = patternMap.get(weekday) || { weekday, startHour: 10, endHour: 8.5 };
              return `
                <div class="work-pattern-row" data-work-pattern-row="${weekday}">
                  <label class="weekday-check">
                    <input type="checkbox" name="workDay-${weekday}" value="1" ${patternMap.has(weekday) ? "checked" : ""} />
                    <span>${label}</span>
                  </label>
                  <select class="mini-select" name="workStartHour-${weekday}" aria-label="${label} 시작 시간">
                    ${timeOptions(pattern.startHour)}
                  </select>
                  <select class="mini-select" name="workEndHour-${weekday}" aria-label="${label} 종료 시간">
                    ${timeOptions(pattern.endHour)}
                  </select>
                </div>
              `;
            },
          )
          .join("")}
      </div>
    `;
  }

  function readWorkPatternsFromFormData(formData) {
    return Array.from({ length: 7 }, (_, weekday) => {
      if (!formData.has(`workDay-${weekday}`)) return null;
      return {
        weekday,
        startHour: parseHourValue(formData.get(`workStartHour-${weekday}`), 10),
        endHour: parseHourValue(formData.get(`workEndHour-${weekday}`), 8.5),
      };
    }).filter(Boolean);
  }

  function readWorkPatternsFromContainer(container) {
    return Array.from(container.querySelectorAll("[data-work-pattern-row]"))
      .map((row) => {
        const weekday = Number(row.dataset.workPatternRow);
        const checked = row.querySelector(`input[name="workDay-${weekday}"]`)?.checked;
        if (!checked) return null;
        return {
          weekday,
          startHour: parseHourValue(row.querySelector(`[name="workStartHour-${weekday}"]`)?.value, 10),
          endHour: parseHourValue(row.querySelector(`[name="workEndHour-${weekday}"]`)?.value, 8.5),
        };
      })
      .filter(Boolean);
  }

  function normalizeWorkPatterns(value) {
    const rawPatterns = Array.isArray(value)
      ? value
      : Array.isArray(value?.workPatterns)
        ? value.workPatterns
        : normalizeWorkWeekdays(value?.workWeekdays).map((weekday) => ({
            weekday,
            startHour: value?.workStartHour,
            endHour: value?.workEndHour,
          }));
    const byDay = new Map();
    rawPatterns.forEach((pattern) => {
      const weekday = Number(pattern.weekday);
      if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) return;
      byDay.set(weekday, {
        weekday,
        startHour: parseHourValue(pattern.startHour, 10),
        endHour: parseHourValue(pattern.endHour, value?.role === "staff" ? 8.5 : 8),
      });
    });
    return Array.from(byDay.values()).sort((a, b) => a.weekday - b.weekday);
  }

  function normalizeWorkWeekdays(values) {
    const list = Array.isArray(values) ? values : values ? [values] : [];
    return Array.from(new Set(list.map(Number).filter((value) => Number.isInteger(value) && value >= 0 && value <= 6))).sort(
      (a, b) => a - b,
    );
  }

  function workPatternSummary(employee) {
    const labels = ["일", "월", "화", "수", "목", "금", "토"];
    const patterns = normalizeWorkPatterns(employee);
    if (!employee.workStartDate || !patterns.length) return "";
    const detail = patterns
      .map((pattern) => `${labels[pattern.weekday]} ${formatHourValue(pattern.startHour)}-${formatHourValue(pattern.endHour)}`)
      .join(", ");
    return `${formatDate(employee.workStartDate)}부터 ${detail}`;
  }

  function salaryConfigFromEmployee(employee, effectiveDate = "0000-00-00") {
    return {
      effectiveDate: normalizeEffectiveDate(effectiveDate),
      salaryType: employee?.salaryType === "fixed" ? "fixed" : "hourly",
      weekdayHourlyRate: Number(employee?.weekdayHourlyRate || 0),
      weekendHourlyRate: Number(employee?.weekendHourlyRate || 0),
      monthlySalary: Number(employee?.monthlySalary || 0),
    };
  }

  function normalizeSalaryChanges(employee) {
    const rawChanges = Array.isArray(employee?.salaryChanges) ? employee.salaryChanges : [];
    const changes = rawChanges
      .map((change) => ({
        effectiveDate: normalizeEffectiveDate(change.effectiveDate),
        salaryType: change.salaryType === "fixed" ? "fixed" : "hourly",
        weekdayHourlyRate: Number(change.weekdayHourlyRate || 0),
        weekendHourlyRate: Number(change.weekendHourlyRate || 0),
        monthlySalary: Number(change.monthlySalary || 0),
      }))
      .filter((change) => change.effectiveDate);
    if (!changes.length) {
      changes.push(salaryConfigFromEmployee(employee, employee?.salaryEffectiveDate || "0000-00-00"));
    }
    const byDate = new Map();
    changes.forEach((change) => {
      byDate.set(change.effectiveDate, change);
    });
    return Array.from(byDate.values()).sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate));
  }

  function ensureSalaryBaseline(employee) {
    employee.salaryChanges = normalizeSalaryChanges(employee);
    if (!employee.salaryChanges.some((change) => change.effectiveDate === "0000-00-00")) {
      employee.salaryChanges.unshift(salaryConfigFromEmployee(employee, "0000-00-00"));
    }
  }

  function upsertSalaryChange(employee, effectiveDate) {
    const next = salaryConfigFromEmployee(employee, effectiveDate || "0000-00-00");
    const changes = normalizeSalaryChanges(employee).filter((change) => change.effectiveDate !== next.effectiveDate);
    changes.push(next);
    employee.salaryChanges = changes.sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate));
  }

  function getSalaryConfigForDate(employee, date) {
    const changes = normalizeSalaryChanges(employee);
    let active = changes[0] || salaryConfigFromEmployee(employee);
    changes.forEach((change) => {
      if (change.effectiveDate === "0000-00-00" || change.effectiveDate <= date) active = change;
    });
    return active;
  }

  function getFixedSalaryPay(employee, monthKey) {
    const [year, month] = monthKey.split("-").map(Number);
    const days = getDaysInMonth(year, month);
    let pay = 0;
    for (let day = 1; day <= days; day += 1) {
      const date = toDateString(year, month, day);
      if (!isEmployeeEmployedOnDate(employee, date)) continue;
      const config = getSalaryConfigForDate(employee, date);
      if (config.salaryType === "fixed") {
        pay += Number(config.monthlySalary || 0) / days;
      }
    }
    return Math.round(pay);
  }

  function normalizeEffectiveDate(value) {
    const date = String(value || "").trim();
    return /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : "0000-00-00";
  }

  function applyEmployeePatternsForMonth(monthKey, targetDb = db) {
    return targetDb.employees
      .filter((employee) => isEmployeeAccessActive(employee))
      .filter((employee) => employee.workStartDate && normalizeWorkPatterns(employee).length)
      .reduce(
        (result, employee) => {
          const applied = applyEmployeeWorkPattern(employee, employee.workStartDate, employee.workPatterns, monthKey, targetDb);
          result.added += applied.added;
          result.skipped += applied.skipped;
          return result;
        },
        { added: 0, skipped: 0 },
      );
  }

  // options.skipPast=true: 오늘 이전 날짜는 다시 채우지 않는다.
  // (기존 직원 '설정 저장'에서 사용. 예전에는 적용 시작일(예: 6/1)부터 과거까지 다시 훑어,
  //  남에게 넘겼거나 원래 없던 요일의 지난 근무가 되살아나 지난 급여 계산이 달라지는 문제가 있었다.)
  // options.previousPatterns: 저장 직전의 요일 근무. 이게 있으면 '예전 기본 요일대로 깔려 있던 손 안 댄 근무'를
  // 새 요일에 맞춰 빼거나 시간을 바꾼다. 교환·넘기기·관리자 수정 등 손댄 근무는 그대로 둔다.
  // 예) 월화수 → 월화금 으로 바꾸면: 손 안 댄 수요일은 빠지고 금요일이 들어간다. 수→목으로 바꿔둔 주는 목요일 그대로 + 금요일 추가.
  function applyEmployeePatternChange(employee, options = {}) {
    const originalStartDate = employee.workStartDate;
    const patterns = normalizeWorkPatterns(employee);
    const empty = { attempted: false, added: 0, skipped: 0, removed: 0, updated: 0, startDate: originalStartDate };
    if (!originalStartDate || !patterns.length) return empty;
    const today = getKoreaDateString();
    const startDate = options.skipPast && originalStartDate < today ? today : originalStartDate;
    const previousPatterns = Array.isArray(options.previousPatterns) ? normalizeWorkPatterns(options.previousPatterns) : null;
    const months = getExistingScheduleMonthsFrom(startDate);
    return months.reduce(
      (result, monthKey) => {
        ensureBaseMonthTemplates(monthKey, db);
        if (previousPatterns) {
          const retired = retireUntouchedBaseSchedules(employee, previousPatterns, patterns, startDate, monthKey, db);
          result.removed += retired.removed;
          result.updated += retired.updated;
        }
        // 손댄 근무는 지우지 않고, 비어 있는 요일에만 기본근무를 채운다.
        const applied = applyEmployeeWorkPattern(employee, startDate, patterns, monthKey, db, false);
        result.added += applied.added;
        result.skipped += applied.skipped;
        result.attempted = result.attempted || applied.attempted;
        return result;
      },
      { ...empty, startDate },
    );
  }

  // 교환·넘기기·대체 승인 기록에 들어 있거나 관리자가 손으로 고친 근무인지(= 자동으로 깔린 기본 근무가 아님).
  function isScheduleTouched(schedule, type, targetDb = db) {
    if (!schedule) return false;
    if (schedule.changedAt) return true;
    const ref = `${type === "staff" ? "staff" : "rx"}:${schedule.id}`;
    return (targetDb.swapRequests || []).some(
      (request) =>
        request &&
        request.status === "approved" &&
        request.type !== "leave" &&
        (normalizeAssignmentRef(request.requesterScheduleId) === ref || normalizeAssignmentRef(request.targetScheduleId) === ref),
    );
  }

  // '예전 요일 근무 그대로 깔려 있고 손 안 댄' 이 사람의 근무를 새 요일 근무에 맞춘다(시작일 이후, 해당 달만).
  //  - 새 요일에 없는 날 → 뺀다
  //  - 새 요일에 있지만 시간이 다른 날 → 시간만 바꾼다
  //  - 예전 요일에 없던 날이나 시간이 달랐던 날(=누군가 일부러 바꾼 것), 손댄 근무 → 그대로 둔다
  function retireUntouchedBaseSchedules(employee, previousPatterns, nextPatterns, startDate, monthKey, targetDb = db) {
    let removed = 0;
    let updated = 0;
    const weekdayOf = (date) => {
      const [year, month, day] = date.split("-").map(Number);
      return getWeekday(year, month, day);
    };
    const handle = (collection, type, ownerKey) => {
      const keep = [];
      collection.forEach((schedule) => {
        if (schedule[ownerKey] !== employee.id || !schedule.date.startsWith(monthKey) || schedule.date < startDate) return keep.push(schedule);
        if (isScheduleTouched(schedule, type, targetDb)) return keep.push(schedule);
        const weekday = weekdayOf(schedule.date);
        const previous = previousPatterns.find((pattern) => pattern.weekday === weekday);
        const next = nextPatterns.find((pattern) => pattern.weekday === weekday);
        const range = getScheduleTimeRange(schedule, type === "staff" ? "staff" : schedule.shiftType);
        if (!next) {
          // 새 요일에 없는 날: 예전 요일에 있던 날이면 기본 근무였던 것이므로 뺀다. 예전 요일에도 없던 날은 따로 넣은 근무 → 둔다.
          if (!previous) return keep.push(schedule);
          removed += 1;
          rememberDeletedSeed(type === "staff" ? "staffSchedules" : "schedules", schedule.id);
          return;
        }
        // 새 요일에 있는 날: 손 안 댄 근무는 설정 시간에 맞춘다.
        // (처음 자동으로 깔린 근무는 설정과 시간이 달라도 '손 안 댄' 것이므로 맞춰야 한다 —
        //  2026-11-04 원영주 월요일 10-8→10-10이 안 바뀐 원인)
        if (next.startHour !== range.start || next.endHour !== range.end) {
          schedule.startHour = next.startHour;
          schedule.endHour = next.endHour;
          if (type === "staff") {
            schedule.hours = getHoursFromRange(next.startHour, next.endHour);
          } else {
            schedule.shiftType = inferShiftTypeFromHours(next.startHour, next.endHour);
          }
          updated += 1;
        }
        keep.push(schedule);
      });
      return keep;
    };
    if (employee.role === "staff") {
      targetDb.staffSchedules = handle(targetDb.staffSchedules, "staff", "staffId");
    } else {
      targetDb.schedules = handle(targetDb.schedules, "rx", "pharmacistId");
    }
    return { removed, updated };
  }

  function getExistingScheduleMonthsFrom(startDate) {
    const startMonth = startDate.slice(0, 7);
    const months = new Set([startMonth]);
    db.schedules.concat(db.staffSchedules).forEach((schedule) => {
      const monthKey = schedule.date.slice(0, 7);
      if (monthKey >= startMonth) months.add(monthKey);
    });
    return Array.from(months).sort();
  }

  function applyEmployeeWorkPattern(employee, startDate, patterns, targetMonth = startDate?.slice(0, 7), targetDb = db, replaceExisting = false) {
    const workPatterns = normalizeWorkPatterns(patterns);
    if (!startDate || !targetMonth || !workPatterns.length) {
      return { attempted: false, added: 0, skipped: 0, startDate };
    }
    const [year, month] = targetMonth.split("-").map(Number);
    if (!year || !month) return { attempted: false, added: 0, skipped: 0, startDate };
    const firstDay = startDate.startsWith(targetMonth) ? Number(startDate.slice(8, 10)) : 1;
    if (targetMonth < startDate.slice(0, 7)) return { attempted: true, added: 0, skipped: 0, startDate };
    if (replaceExisting) removeEmployeeSchedulesFromMonth(targetDb, employee.id, targetMonth, firstDay);
    let added = 0;
    let skipped = 0;
    for (let day = firstDay; day <= getDaysInMonth(year, month); day += 1) {
      const pattern = workPatterns.find((item) => item.weekday === getWeekday(year, month, day));
      if (!pattern) continue;
      const date = toDateString(year, month, day);
      if (!isEmployeeAvailableForScheduleDate(employee, date)) continue;
      // 교환·넘기기·대체로 남에게 준 날, 관리자가 손으로 빼낸 날은 '일부러 빠진 날'이므로 다시 채우지 않는다.
      if (wasEmployeeIntentionallyRemovedOnDate(targetDb, employee.id, date)) {
        skipped += 1;
        continue;
      }
      if (addEmployeeScheduleForDate(targetDb, employee, date, pattern.startHour, pattern.endHour)) {
        added += 1;
      } else {
        skipped += 1;
      }
    }
    return { attempted: true, added, skipped, startDate };
  }

  // 이 사람이 그 날짜에서 '일부러' 빠졌는지 판정한다.
  //  1) 승인된 교환·넘기기·대체 기록에서 원래 주인이 이 사람이었고, 지금은 다른 사람이 그 근무를 갖고 있는 경우
  //  2) 관리자가 근무표에서 손으로 사람을 바꿔(changeOriginal에 원래 주인이 남음) 이 사람이 빠진 경우
  // 이런 날은 기본 근무표(요일 패턴)를 다시 채울 때 건너뛴다. 그래야 넘겨받은 사람이 원상복귀되지 않는다.
  function wasEmployeeIntentionallyRemovedOnDate(targetDb, employeeId, date) {
    if (!employeeId || !date) return false;
    const rxById = new Map(targetDb.schedules.map((schedule) => [schedule.id, schedule]));
    const staffById = new Map(targetDb.staffSchedules.map((schedule) => [schedule.id, schedule]));
    const lookup = (ref) => {
      const raw = String(ref || "");
      if (!raw) return null;
      if (raw.startsWith("staff:")) {
        const schedule = staffById.get(raw.slice(6));
        return schedule ? { date: schedule.date, ownerId: schedule.staffId } : null;
      }
      const schedule = rxById.get(raw.startsWith("rx:") ? raw.slice(3) : raw);
      return schedule ? { date: schedule.date, ownerId: schedule.pharmacistId } : null;
    };
    const removedByRequest = (targetDb.swapRequests || []).some((request) => {
      if (!request || request.status !== "approved" || request.type === "leave") return false;
      const requesterSide = lookup(request.requesterScheduleId);
      if (requesterSide && requesterSide.date === date && (request.requesterOriginalPharmacistId || request.requesterId) === employeeId && requesterSide.ownerId !== employeeId) {
        return true;
      }
      const targetSide = lookup(request.targetScheduleId);
      return Boolean(
        targetSide && targetSide.date === date && (request.targetOriginalPharmacistId || request.targetId) === employeeId && targetSide.ownerId !== employeeId,
      );
    });
    if (removedByRequest) return true;
    const removedByManualEdit =
      targetDb.schedules.some((schedule) => schedule.date === date && schedule.changeOriginal?.pharmacistId === employeeId && schedule.pharmacistId !== employeeId) ||
      targetDb.staffSchedules.some((schedule) => schedule.date === date && schedule.changeOriginal?.staffId === employeeId && schedule.staffId !== employeeId);
    return removedByManualEdit;
  }

  function removeEmployeeSchedulesFromMonth(targetDb, employeeId, monthKey, firstDay) {
    const minDate = `${monthKey}-${pad(firstDay)}`;
    targetDb.schedules = targetDb.schedules.filter(
      (schedule) => schedule.pharmacistId !== employeeId || schedule.date < minDate || !schedule.date.startsWith(monthKey),
    );
    targetDb.staffSchedules = targetDb.staffSchedules.filter(
      (schedule) => schedule.staffId !== employeeId || schedule.date < minDate || !schedule.date.startsWith(monthKey),
    );
  }

  function addEmployeeScheduleForDate(targetDb, employee, date, startHour, endHour) {
    if (!isEmployeeAvailableForScheduleDate(employee, date)) return false;
    // 인원 제한: 기본은 시간대별 2명이지만, 요일 근무 설정을 바꿀 때는 4명까지 허용한다(2026-11-04 점주 요청).
    // 예전엔 2명(10-8은 3명)이 차 있으면 새 요일 근무가 조용히 빠져 "저장했는데 안 바뀐다"는 문제가 있었다.
    if (employee.role === "staff") {
      const sameDateSchedules = targetDb.staffSchedules.filter((schedule) => schedule.date === date);
      if (sameDateSchedules.some((schedule) => schedule.staffId === employee.id) || sameDateSchedules.length >= PATTERN_FILL_MAX_PER_SHIFT) return false;
      targetDb.staffSchedules.push({
        id: makeId("staff"),
        date,
        staffId: employee.id,
        startHour,
        endHour,
        hours: getHoursFromRange(startHour, endHour),
      });
      return true;
    }
    if (!["admin", "pharmacist"].includes(employee.role)) return false;
    const shiftType = inferShiftTypeFromHours(startHour, endHour);
    const sameDateSchedules = targetDb.schedules.filter((schedule) => schedule.date === date);
    if (sameDateSchedules.some((schedule) => schedule.pharmacistId === employee.id)) return false;
    const sameShiftCount = sameDateSchedules.filter((schedule) => schedule.shiftType === shiftType).length;
    if (sameShiftCount >= PATTERN_FILL_MAX_PER_SHIFT) return false;
    targetDb.schedules.push({
      id: makeId("sch"),
      date,
      shiftType,
      pharmacistId: employee.id,
      startHour,
      endHour,
    });
    return true;
  }

  function inferShiftTypeFromHours(startHour, endHour) {
    const end = normalizeHourValue(endHour);
    return end === 10 ? "10pm" : "8pm";
  }

  function getDefaultTimeRange(type) {
    if (type === "8pm") return { start: 10, end: 8 };
    if (type === "staff") return { start: 10, end: 8.5 };
    if (type === "irregular") return { start: 10, end: 8 };
    return { start: 10, end: 10 };
  }

  function getScheduleTimeRange(schedule, fallbackType = schedule?.shiftType) {
    const defaults = getDefaultTimeRange(fallbackType);
    return {
      start: parseHourValue(schedule?.startHour, defaults.start),
      end: parseHourValue(schedule?.endHour, defaults.end),
    };
  }

  // 설날·추석 '당일'(연휴 제외)은 1년에 2일, 낮 12시에 오픈한다.
  function isNoonOpenDay(date) {
    const holiday = getHoliday(date);
    if (!holiday) return false;
    const name = String(holiday.name || "").trim();
    if (!name || name.includes("연휴")) return false;
    return name === "설날" || name === "추석" || name === "한가위";
  }

  // 12시 오픈일에는 시작 시간을 12시로 당긴다(그만큼 근무시간이 줄어 시급 급여가 2시간분 줄어든다).
  // 월급(고정급) 직원은 시급률이 0이라 급여가 그대로 유지된다.
  function applyNoonOpenStart(startHour, date) {
    const start = normalizeHourValue(startHour);
    return isNoonOpenDay(date) && start < 12 ? 12 : start;
  }

  // 근무표 시간 표시. 12시 오픈일에는 10-10/10-8 대신 12-10/12-8로 보여준다.
  function shiftLabelForDate(shiftType, date) {
    if (isNoonOpenDay(date)) {
      if (shiftType === "10pm") return "12-10";
      if (shiftType === "8pm") return "12-8";
    }
    return SHIFT_META[shiftType]?.label || "";
  }

  function getRxScheduleHours(schedule) {
    const range = getScheduleTimeRange(schedule, schedule?.shiftType);
    return getHoursFromRange(applyNoonOpenStart(range.start, schedule?.date), range.end);
  }

  function getStaffScheduleHours(schedule) {
    const range = getScheduleTimeRange(schedule, "staff");
    return getHoursFromRange(applyNoonOpenStart(range.start, schedule?.date), range.end);
  }

  function getHoursFromRange(start, end) {
    const normalizedStart = normalizeHourValue(start);
    const normalizedEnd = normalizeHourValue(end);
    const hours = normalizedStart >= normalizedEnd ? 12 - normalizedStart + normalizedEnd : normalizedEnd - normalizedStart;
    return Number(hours.toFixed(2));
  }

  function parseHourValue(value, fallback) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }

  function normalizeHourValue(value) {
    return Math.round(parseHourValue(value, 0) * 2) / 2;
  }

  function formatHourValue(value) {
    const normalized = normalizeHourValue(value);
    const hour = Math.floor(normalized);
    return normalized % 1 === 0.5 ? `${hour}:30` : `${hour}`;
  }

  function getScheduleTimeLabel(schedule, fallbackType = schedule?.shiftType) {
    const range = getScheduleTimeRange(schedule, fallbackType);
    return `${formatHourValue(range.start)}-${formatHourValue(range.end)}`;
  }

  function formatHours(value) {
    return Number(value || 0).toLocaleString("ko-KR", { maximumFractionDigits: 1 });
  }

  function snapshotRxSchedule(schedule) {
    return {
      shiftType: schedule.shiftType,
      pharmacistId: schedule.pharmacistId,
      startHour: schedule.startHour,
      endHour: schedule.endHour,
      ...(schedule.payAsWeekend ? { payAsWeekend: true } : {}), // 표시가 있을 때만 포함(옛 기록과 비교가 틀어지지 않게)
    };
  }

  function snapshotStaffSchedule(schedule) {
    return {
      staffId: schedule.staffId,
      startHour: schedule.startHour,
      endHour: schedule.endHour,
      hours: schedule.hours,
    };
  }

  function isScheduleSnapshotChanged(before, after) {
    return JSON.stringify(before || {}) !== JSON.stringify(after || {});
  }

  function markManualScheduleChange(schedule, type, before, userId) {
    if (!schedule.changeOriginal || typeof schedule.changeOriginal !== "object") {
      schedule.changeOriginal = before;
    }
    schedule.changedAt = nowIso();
    schedule.changedBy = userId || "";
    schedule.changeType = type === "staff" ? "staff-manual" : "rx-manual";
  }

  function describeScheduleChange(before, after, type) {
    const beforeText = type === "staff" ? describeStaffSchedule(before) : describeRxSchedule(before);
    const afterText = type === "staff" ? describeStaffSchedule(after) : describeRxSchedule(after);
    if (beforeText === afterText) return "변경 전후 내용이 같습니다.";
    return `변경 전: ${beforeText}\n변경 후: ${afterText}`;
  }

  function describeAssignmentChanges(changes) {
    return changes
      .map(({ before, after }, index) => `${index + 1}. ${describeAssignment(before)} → ${describeAssignment(after)}`)
      .join("\n");
  }

  function describeAssignment(assignment) {
    if (!assignment) return "삭제된 근무";
    const employee = getEmployee(assignment.personId);
    const timeLabel =
      assignment.type === "staff"
        ? `직원 ${getScheduleTimeLabel(assignment.raw, "staff")}`
        : getScheduleTimeLabel(assignment.raw, assignment.shiftType);
    return `${formatDate(assignment.date)} ${timeLabel} · ${employee?.name || "미배정"} · ${formatHours(assignment.hours)}시간`;
  }

  function describeRxSchedule(schedule) {
    const employee = getEmployee(schedule.pharmacistId);
    return `${getScheduleTimeLabel(schedule)} · ${employee?.name || "미배정"} · ${formatHours(getRxScheduleHours(schedule))}시간`;
  }

  function describeStaffSchedule(schedule) {
    const employee = getEmployee(schedule.staffId);
    return `직원 ${getScheduleTimeLabel(schedule, "staff")} · ${employee?.name || "미배정"} · ${formatHours(getStaffScheduleHours(schedule))}시간`;
  }

  function getSchedulesByDate(date) {
    return db.schedules
      .filter((schedule) => schedule.date === date)
      .filter((schedule) => isEmployeeAvailableForScheduleDate(getEmployee(schedule.pharmacistId), schedule.date))
      .sort((a, b) => sortSchedulesByMonthlyPay(a, b, date.slice(0, 7)));
  }

  function getStaffSchedulesByDate(date) {
    return db.staffSchedules
      .filter((schedule) => schedule.date === date)
      .filter((schedule) => isEmployeeAvailableForScheduleDate(getEmployee(schedule.staffId), schedule.date))
      .sort(sortStaffSchedulesByCalendarOrder);
  }

  function getDefaultStaffType(employee) {
    if (employee?.role !== "staff") return "";
    return employee.id === "emp-subin" || employee.name === "김수빈" ? "staff1" : "staff2";
  }

  function employeeCategory(employee) {
    if (!employee) return "";
    if (employee.role === "staff") return employee.staffType || getDefaultStaffType(employee);
    return employee.role;
  }

  function getEmployeeRoleKind(employee) {
    const category = employeeCategory(employee);
    return normalizeRoleKind(category, "pharmacist");
  }

  function normalizeRoleKind(value, fallback = "pharmacist") {
    return ["admin", "pharmacist", "staff1", "staff2"].includes(value) ? value : fallback;
  }

  function roleKindToRoleInfo(roleKind) {
    if (roleKind === "admin") return { role: "admin", staffType: "" };
    if (roleKind === "staff1") return { role: "staff", staffType: "staff1" };
    if (roleKind === "staff2") return { role: "staff", staffType: "staff2" };
    return { role: "pharmacist", staffType: "" };
  }

  function roleKindOptions(selected) {
    const options = [
      ["admin", "관리자"],
      ["pharmacist", "근무약사"],
      ["staff1", "직원1"],
      ["staff2", "직원2"],
    ];
    return options
      .map(([value, label]) => `<option value="${value}" ${selected === value ? "selected" : ""}>${label}</option>`)
      .join("");
  }

  function syncRoleKindFields(container) {
    if (!container) return;
    const roleKind = normalizeRoleKind(container.querySelector('[name="roleKind"]')?.value, "pharmacist");
    container.dataset.roleKind = roleKind;
    const leaveInput = container.querySelector('[name="leaveAllowance"]');
    if (leaveInput) {
      leaveInput.disabled = roleKind !== "staff1";
      if (roleKind !== "staff1") leaveInput.value = "0";
    }
    container.querySelectorAll('[name^="workEndHour-"]').forEach((select) => {
      select.value = ["staff1", "staff2"].includes(roleKind) ? "8.5" : "8";
    });
  }

  function syncScheduleKindFields(form) {
    if (!form) return;
    const nextKind = form.querySelector('[name="shiftType"]')?.value || "10pm";
    form.dataset.scheduleKind = nextKind;
    const range = getDefaultTimeRange(nextKind);
    const start = form.querySelector('[name="startHour"]');
    const end = form.querySelector('[name="endHour"]');
    if (start) start.value = String(range.start);
    if (end) end.value = String(range.end);
  }

  function employeeDisplayRole(employee) {
    if (!employee) return "";
    if (employee.role === "staff") return STAFF_TYPE_LABELS[employeeCategory(employee)] || "직원";
    return ROLE_LABELS[employee.role] || employee.role;
  }

  function workerOptionLabel(employee) {
    return `${employee.name} (${employeeDisplayRole(employee)})`;
  }

  function getEmployeeHireDate(employee) {
    return employee?.hireDate || employee?.firstWorkStartDate || employee?.workStartDate || "";
  }

  function getEmployeeFirstWorkStartDate(employee) {
    return minDate(employee?.firstWorkStartDate, findFirstEmployeeWorkDate(employee?.id), employee?.workStartDate);
  }

  function isEmployeeVisibleInMonth(employee, monthKey) {
    if (!employee || !monthKey) return false;
    const [year, month] = monthKey.split("-").map(Number);
    const monthStart = `${monthKey}-01`;
    const monthEnd = toDateString(year, month, getDaysInMonth(year, month));
    const startDate = getEmployeeHireDate(employee) || getEmployeeFirstWorkStartDate(employee) || employee.workStartDate || "";
    const endDate = employee.resignationDate || "";
    if (startDate && startDate > monthEnd) return false;
    if (endDate && endDate < monthStart) return false;
    if (employee.status === "resigned" && !endDate) return [...db.schedules, ...db.staffSchedules].some(item => (item.pharmacistId === employee.id || item.staffId === employee.id) && item.date >= monthStart);
    return true;
  }

  function employeeTenureText(employee) {
    const hireDate = getEmployeeHireDate(employee);
    const firstWorkDate = getEmployeeFirstWorkStartDate(employee);
    const tenureText = firstWorkDate ? formatTenureFrom(firstWorkDate) : "근속 정보 없음";
    const parts = [];
    if (hireDate) parts.push(`입사 ${formatDate(hireDate)}`);
    if (firstWorkDate) parts.push(`첫 근무 ${formatDate(firstWorkDate)}`);
    parts.push(tenureText);
    return parts.join(" · ");
  }

  function employeeRecentStartText(employee) {
    const date = employee?.lastModifiedStartDate || employee?.workStartDate || employee?.salaryEffectiveDate || "";
    return date ? `최근 적용 ${formatDate(date)}` : "최근 적용일 없음";
  }

  function formatTenureFrom(startDate) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate || "")) return "";
    const [startYear, startMonth, startDay] = startDate.split("-").map(Number);
    const [todayYear, todayMonth, todayDay] = getKoreaDateString().split("-").map(Number);
    let elapsedMonths = (todayYear - startYear) * 12 + (todayMonth - startMonth);
    if (todayDay < startDay) elapsedMonths -= 1;
    const inclusiveMonths = Math.max(1, elapsedMonths + 1);
    const years = Math.floor((inclusiveMonths - 1) / 12);
    const months = ((inclusiveMonths - 1) % 12) + 1;
    return years ? `${years}년 ${months}개월차` : `${months}개월차`;
  }

  function employeeStatusText(employee) {
    if (!employee) return "";
    if (employee.status === "active" && employee.resignationDate) {
      return `${formatDate(employee.resignationDate)}까지 근무`;
    }
    return STATUS_LABELS[employee.status] || employee.status;
  }

  function canSwapEmployees(left, right) {
    const leftCategory = employeeCategory(left);
    const rightCategory = employeeCategory(right);
    const leftIsStaff = ["staff1", "staff2"].includes(leftCategory);
    const rightIsStaff = ["staff1", "staff2"].includes(rightCategory);
    if (!left || !right || left.id === right.id) return false;
    if (!isEmployeeAccessActive(left) || !isEmployeeAccessActive(right)) return false;
    if (leftCategory === "staff2" || rightCategory === "staff2") return false;
    if (leftCategory === "pharmacist" && rightCategory === "pharmacist") return true;
    if (leftCategory === "admin" && rightCategory === "pharmacist") return true;
    if (leftCategory === "pharmacist" && rightCategory === "admin") return true;
    if (leftIsStaff && rightIsStaff) return true;
    if (leftCategory === "admin" && rightIsStaff) return true;
    if (rightCategory === "admin" && leftIsStaff) return true;
    return false;
  }

  function canHandoffEmployee(employee) {
    const category = employeeCategory(employee);
    return ["admin", "pharmacist"].includes(category) && isEmployeeAccessActive(employee);
  }

  function normalizeAssignmentRef(value) {
    const raw = String(value || "");
    if (!raw) return "";
    if (raw.startsWith("rx:") || raw.startsWith("staff:")) return raw;
    if (db.schedules.some((schedule) => schedule.id === raw)) return `rx:${raw}`;
    if (db.staffSchedules.some((schedule) => schedule.id === raw)) return `staff:${raw}`;
    return raw;
  }

  function getSwapAssignment(value) {
    const ref = normalizeAssignmentRef(value);
    if (!ref) return null;
    if (ref.startsWith("staff:")) {
      const id = ref.slice(6);
      const schedule = db.staffSchedules.find((item) => item.id === id);
      if (!schedule) return null;
      return {
        ref,
        id,
        type: "staff",
        date: schedule.date,
        personId: schedule.staffId,
        raw: schedule,
        shiftType: "staff",
        hours: getStaffScheduleHours(schedule),
      };
    }
    const id = ref.startsWith("rx:") ? ref.slice(3) : ref;
    const schedule = db.schedules.find((item) => item.id === id);
    if (!schedule) return null;
    return {
      ref: `rx:${id}`,
      id,
      type: "rx",
      date: schedule.date,
      personId: schedule.pharmacistId,
      raw: schedule,
      shiftType: schedule.shiftType,
      hours: getRxScheduleHours(schedule),
    };
  }

  function setAssignmentPerson(ref, personId) {
    const assignment = getSwapAssignment(ref);
    if (!assignment) return;
    if (assignment.type === "staff") {
      assignment.raw.staffId = personId;
    } else {
      assignment.raw.pharmacistId = personId;
    }
  }

  function getAllAssignments(monthKey = monthCursor) {
    const cacheKey = monthKey || "__all__";
    if (assignmentsCache.has(cacheKey)) return assignmentsCache.get(cacheKey).slice();
    const monthFilter = (schedule) => !monthKey || schedule.date.startsWith(monthKey);
    const rxAssignments = db.schedules.filter(monthFilter).map((schedule) => getSwapAssignment(`rx:${schedule.id}`));
    const staffAssignments = db.staffSchedules.filter(monthFilter).map((schedule) => getSwapAssignment(`staff:${schedule.id}`));
    const assignments = rxAssignments
      .concat(staffAssignments)
      .filter(Boolean)
      .filter((assignment) => isEmployeeAvailableForScheduleDate(getEmployee(assignment.personId), assignment.date))
      .sort(sortAssignments);
    assignmentsCache.set(cacheKey, assignments);
    return assignments.slice();
  }

  function getPendingSwapForSchedule(scheduleId) {
    const ref = normalizeAssignmentRef(scheduleId);
    return db.swapRequests.find(
      (request) =>
        request.status === "pending" &&
        (normalizeAssignmentRef(request.requesterScheduleId) === ref || normalizeAssignmentRef(request.targetScheduleId) === ref),
    );
  }

  function hasPendingSwapOnDate(date) {
    return db.swapRequests.some((request) => {
      if (request.status !== "pending") return false;
      const requesterSchedule = getSwapAssignment(request.requesterScheduleId);
      const targetSchedule = getSwapAssignment(request.targetScheduleId);
      return requesterSchedule?.date === date || targetSchedule?.date === date;
    });
  }

  function getHoliday(date) {
    return db.holidays.find((holiday) => holiday.date === date);
  }

  function displayHolidayName(name) {
    return String(name || "").includes("대체공휴일") ? "대체공휴일" : name || "";
  }

  function getAvailableOwnSchedules(userId) {
    const { start, end } = getFutureSwapDateWindow();
    return getAllAssignments("")
      .filter((assignment) => assignment.date >= start && assignment.date <= end)
      .filter((assignment) => assignment.personId === userId)
      .filter((assignment) => !hasPendingForSchedule(assignment.ref))
      .sort(sortAssignments);
  }

  function getAvailableSwapTargetEmployees(userId) {
    const user = getEmployee(userId);
    return db.employees
      .filter((employee) => employee.id !== userId)
      .filter((employee) => isEmployeeAccessActive(employee) && canSwapEmployees(user, employee))
      .filter((employee) => getAvailableTargetSchedules(userId, employee.id).length)
      .sort((a, b) => {
        if (a.role === "admin" && b.role !== "admin") return -1;
        if (b.role === "admin" && a.role !== "admin") return 1;
        return a.name.localeCompare(b.name, "ko");
      });
  }

  function getFutureSwapDateWindow() {
    const start = getKoreaDateString();
    const [year, month, day] = start.split("-").map(Number);
    const endMonth = new Date(Date.UTC(year, month - 1 + 2, 1));
    const endDay = Math.min(day, getDaysInMonth(endMonth.getUTCFullYear(), endMonth.getUTCMonth() + 1));
    const endBase = new Date(Date.UTC(endMonth.getUTCFullYear(), endMonth.getUTCMonth(), endDay));
    const end = toDateString(endBase.getUTCFullYear(), endBase.getUTCMonth() + 1, endBase.getUTCDate());
    return { start, end };
  }

  function isWithinFutureSwapWindow(date) {
    const { start, end } = getFutureSwapDateWindow();
    return Boolean(date && date >= start && date <= end);
  }

  function getAvailableTargetSchedules(userId, targetEmployeeId = "") {
    const user = getEmployee(userId);
    const { start, end } = getFutureSwapDateWindow();
    const assignments = getAllAssignments("");
    // 같은 날 교환도 허용한다(내가 10-10, 상대가 같은 날 10-8인 경우 등).
    // 10-10 ↔ 10-8 교환은 근무종류 제약 없이 가능(canSwapEmployees는 역할만 확인).
    return assignments
      .filter((assignment) => assignment.personId !== userId)
      .filter((assignment) => !targetEmployeeId || assignment.personId === targetEmployeeId)
      .filter((assignment) => assignment.date >= start && assignment.date <= end)
      // 퇴사 예정자는 마지막 근무일 이후 날짜의 근무를 받아올 수 없다(연차일도 제외).
      .filter((assignment) => isEmployeeAvailableForScheduleDate(user, assignment.date))
      .filter((assignment) => {
        const employee = getEmployee(assignment.personId);
        if (employeeCategory(user) === "staff2" && employee?.role === "admin") return false;
        return isEmployeeAccessActive(employee) && canSwapEmployees(user, employee);
      })
      .filter((assignment) => !hasPendingForSchedule(assignment.ref))
      .sort(sortAssignments);
  }

  function getAvailableHandoffOwnSchedules(userId) {
    const user = getEmployee(userId);
    if (!canHandoffEmployee(user)) return [];
    const { start, end } = getFutureSwapDateWindow();
    return getAllAssignments("")
      .filter((assignment) => assignment.date >= start && assignment.date <= end)
      .filter((assignment) => assignment.type === "rx")
      .filter((assignment) => assignment.personId === userId)
      .filter((assignment) => !hasPendingForSchedule(assignment.ref))
      .sort(sortAssignments);
  }

  function getAvailableHandoffTargets(userId) {
    const user = getEmployee(userId);
    if (!canHandoffEmployee(user)) return [];
    return db.employees
      .filter((employee) => employee.id !== userId)
      .filter((employee) => canHandoffEmployee(employee))
      .filter((employee) => isEmployeeAccessActive(employee))
      .sort((a, b) => {
        if (a.role === "admin" && b.role !== "admin") return -1;
        if (b.role === "admin" && a.role !== "admin") return 1;
        return a.name.localeCompare(b.name, "ko");
      });
  }

  function getAvailableCoverageSchedules(userId) {
    const user = getEmployee(userId);
    if (!["staff1", "staff2"].includes(employeeCategory(user))) return [];
    const { start, end } = getFutureSwapDateWindow();
    return getAllAssignments("")
      .filter((assignment) => assignment.date >= start && assignment.date <= end)
      .filter((assignment) => assignment.type === "staff")
      .filter((assignment) => assignment.personId === userId)
      .filter((assignment) => !hasPendingForSchedule(assignment.ref))
      .sort(sortAssignments);
  }

  function getLeavePeriodStart(employee) {
    if (employee?.leaveCycleStartDate) {
      return getCurrentAnnualCycleStart(employee.leaveCycleStartDate);
    }
    return employee?.lastModifiedStartDate || employee?.workStartDate || employee?.salaryEffectiveDate || employee?.firstWorkStartDate || "";
  }

  function getCurrentAnnualCycleStart(startDate, referenceDate = getKoreaDateString()) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate || "")) return "";
    const [, month, day] = startDate.split("-");
    let year = Number(referenceDate.slice(0, 4));
    let candidate = `${year}-${month}-${day}`;
    if (candidate > referenceDate) {
      candidate = `${year - 1}-${month}-${day}`;
    }
    return candidate;
  }

  function getLeaveDatesInCurrentPeriod(employee) {
    const periodStart = getLeavePeriodStart(employee);
    return (Array.isArray(employee?.leaveDates) ? employee.leaveDates : [])
      .filter((date) => !periodStart || date >= periodStart)
      .sort();
  }

  function getLeaveRequests(employeeId, status = "", fromDate = "") {
    return db.swapRequests
      .filter((request) => request.type === "leave")
      .filter((request) => request.requesterId === employeeId)
      .filter((request) => !status || request.status === status)
      .filter((request) => !fromDate || request.leaveDate >= fromDate)
      .sort(sortRecent);
  }

  function getVisibleCompletedPharmacistSwaps() {
    return db.swapRequests.filter(isCompletedPharmacistSwap).filter((request) => !isPastRequestByWorkDate(request));
  }

  function getVisibleCompletedWorkChanges() {
    return db.swapRequests
      .filter(isCompletedWorkChange)
      .filter((request) => !isPastRequestByWorkDate(request) || ["admin-swap","admin-handoff"].includes(request.type))
      .filter((request) => !isRequestScheduleDeleted(request));
  }

  function getAdminVisibleRequests() {
    return db.swapRequests.filter(
      (request) => !(isCompletedWorkChange(request) && isPastRequestByWorkDate(request)) && !isRequestScheduleDeleted(request),
    );
  }

  // 참조하던 근무가 전부 삭제돼(=날짜를 알 수 없어) 목록에 의미 없이 남는 변경 요청인지 판단한다.
  // 실제 데이터는 지우지 않고, 목록에 안 보이게만(자동 숨김) 하기 위한 기준이다.
  function isRequestScheduleDeleted(request) {
    if (!request || request.cancelReason) return false;
    if (request.type === "leave") return false; // 휴무 요청은 근무 참조가 아니라 날짜(leaveDate) 기준이라 해당 없음
    if (request.leaveDate) return false; // 날짜를 직접 들고 있으면 유지
    const refs = [request.requesterScheduleId, request.targetScheduleId].filter(Boolean);
    if (!refs.length) return false; // 애초에 근무 참조가 없던 요청은 건드리지 않음
    return refs.every((ref) => !getSwapAssignment(ref)); // 참조한 근무가 전부 사라졌으면 삭제된 것으로 본다
  }

  function isCompletedPharmacistSwap(request) {
    if (!request || request.status !== "approved" || request.type === "coverage" || request.type === "leave" || ["handoff", "admin-handoff"].includes(request.type)) return false;
    return getEmployee(request.requesterId)?.role === "pharmacist" && getEmployee(request.targetId)?.role === "pharmacist";
  }

  function isCompletedWorkChange(request) {
    return Boolean(request) && request.status === "approved" && request.type !== "leave";
  }

  function isPastRequestByWorkDate(request) {
    const today = getKoreaDateString();
    const dates = getRequestWorkDates(request);
    return dates.length > 0 && dates.every((date) => date < today);
  }

  function isExpiredPendingWorkRequest(request) {
    return Boolean(request && request.status === "pending" && request.type !== "leave" && getRequestWorkDates(request).some((date) => date < getKoreaDateString()));
  }

  function getRequestWorkDates(request) {
    const dates = [request.leaveDate, getSwapAssignment(request.requesterScheduleId)?.date || request.requesterWorkDate, getSwapAssignment(request.targetScheduleId)?.date || request.targetWorkDate];
    return dates.filter(Boolean);
  }

  function hasPendingForSchedule(scheduleId) {
    const ref = normalizeAssignmentRef(scheduleId);
    return db.swapRequests.some(
      (request) =>
        request.status === "pending" &&
        (normalizeAssignmentRef(request.requesterScheduleId) === ref || normalizeAssignmentRef(request.targetScheduleId) === ref),
    );
  }

  function getSwapDuplicateMessage(requesterId, targetId, requesterSchedule, targetSchedule) {
    if (!requesterSchedule || !targetSchedule) return "";
    if (requesterSchedule.date === targetSchedule.date) return "";
    const assignments = getAllAssignments("");
    const targetAlreadyOnRequesterDate = assignments.some(
      (assignment) =>
        assignment.ref !== requesterSchedule.ref &&
        assignment.date === requesterSchedule.date &&
        assignment.personId === targetId &&
        !isAllowedAdminPositionOverlap(targetId, assignment, requesterSchedule),
    );
    if (targetAlreadyOnRequesterDate) {
      const target = getEmployee(targetId);
      return `${target?.name || "상대 근무자"}님은 이미 ${formatDate(requesterSchedule.date)}에 근무가 있어 교체할 수 없습니다.`;
    }
    const requesterAlreadyOnTargetDate = assignments.some(
      (assignment) =>
        assignment.ref !== targetSchedule.ref &&
        assignment.date === targetSchedule.date &&
        assignment.personId === requesterId &&
        !isAllowedAdminPositionOverlap(requesterId, assignment, targetSchedule),
    );
    if (requesterAlreadyOnTargetDate) {
      const requester = getEmployee(requesterId);
      return `${requester?.name || "요청자"}님은 이미 ${formatDate(targetSchedule.date)}에 근무가 있어 교체할 수 없습니다.`;
    }
    return "";
  }

  function getHandoffDuplicateMessage(targetId, requesterSchedule) {
    if (!requesterSchedule) return "";
    const target = getEmployee(targetId);
    const alreadyAssigned = getAllAssignments("").some(
      (assignment) =>
        assignment.ref !== requesterSchedule.ref &&
        assignment.date === requesterSchedule.date &&
        assignment.personId === targetId &&
        !isAllowedAdminPositionOverlap(targetId, assignment, requesterSchedule),
    );
    return alreadyAssigned ? `${target?.name || "받을 근무자"}님은 이미 ${formatDate(requesterSchedule.date)}에 근무가 있어 넘길 수 없습니다.` : "";
  }

  function isAllowedAdminPositionOverlap(employeeId, existingAssignment, incomingAssignment) {
    const employee = getEmployee(employeeId);
    return (
      employee?.role === "admin" &&
      existingAssignment?.date === incomingAssignment?.date &&
      existingAssignment?.type !== incomingAssignment?.type
    );
  }

  function getSalaryStats(employeeId, monthKey) {
    const cacheKey = `${monthKey}:${employeeId}`;
    if (salaryStatsCache.has(cacheKey)) return salaryStatsCache.get(cacheKey);
    const employee = getEmployee(employeeId);
    const schedules = getAllAssignments(monthKey).filter((assignment) => assignment.personId === employeeId);
    const tenCount = schedules.filter((schedule) => schedule.shiftType === "10pm").length;
    const eightCount = schedules.filter((schedule) => schedule.shiftType === "8pm").length;
    const staffCount = schedules.filter((schedule) => schedule.type === "staff").length;
    const salaryRows = schedules.map((schedule) => {
      const hours = Number(schedule.hours || 0);
      // 주말·공휴일이거나, 관리자가 그 근무에 '주말 시급으로 계산' 표시를 해 둔 경우(예외 처리)
      const weekend = isWeekendDate(schedule.date) || Boolean(schedule.raw?.payAsWeekend);
      const salaryConfig = getSalaryConfigForDate(employee, schedule.date);
      const hourlyRate = salaryConfig.salaryType === "fixed" ? 0 : Number(weekend ? salaryConfig.weekendHourlyRate || 0 : salaryConfig.weekdayHourlyRate || 0);
      const range = getScheduleTimeRange(schedule.raw,schedule.shiftType);
      const actualStart = applyNoonOpenStart(range.start,schedule.date);
      return {
        date: schedule.date,
        label: `${formatDate(schedule.date)} ${schedule.type === "staff" ? "직원근무 " : ""}${formatHourValue(actualStart)}-${formatHourValue(range.end)}`,
        hours,
        weekend,
        exception: Boolean(schedule.raw?.payAsWeekend),
        hourlyRate,
        pay: hourlyRate * hours,
      };
    });
    const totalHours = salaryRows.reduce((sum, row) => sum + row.hours, 0);
    const weekdayHours = salaryRows.filter((row) => !row.weekend).reduce((sum, row) => sum + row.hours, 0);
    const weekendHours = salaryRows.filter((row) => row.weekend).reduce((sum, row) => sum + row.hours, 0);
    const weekdayPay = salaryRows.filter((row) => !row.weekend).reduce((sum, row) => sum + row.pay, 0);
    const weekendPay = salaryRows.filter((row) => row.weekend).reduce((sum, row) => sum + row.pay, 0);
    const fixedPay = getFixedSalaryPay(employee, monthKey);
    const totalPay = fixedPay + salaryRows.reduce((sum, row) => sum + row.pay, 0);
    const result = {
      rows: salaryRows,
      totalCount: schedules.length,
      tenCount,
      eightCount,
      staffCount,
      totalHours,
      weekdayHours,
      weekendHours,
      weekdayPay,
      weekendPay,
      fixedPay,
      totalPay,
    };
    salaryStatsCache.set(cacheKey, result);
    return result;
  }

  function assignmentOptionLabel(assignment, includeName = false) {
    if (!assignment) return "삭제된 근무";
    return assignmentOptionLabelWithOwner(assignment, assignment.personId, includeName);
  }

  function assignmentOptionLabelWithOwner(assignment, ownerId, includeName = false) {
    if (!assignment) return "삭제된 근무";
    const employee = getEmployee(ownerId || assignment.personId);
    const workLabel = assignment.type === "staff" ? "(직원근무)" : getScheduleTimeLabel(assignment.raw, assignment.shiftType);
    const label = `${formatDate(assignment.date)} ${workLabel}`;
    return includeName ? `${label} · ${employee?.name || "알 수 없음"}` : label;
  }

  function salaryBasisText(employee) {
    const monthEnd = getMonthEndDate(monthCursor);
    const config = getSalaryConfigForDate(employee, monthEnd);
    const effectiveLabel = config.effectiveDate === "0000-00-00" ? "" : `${formatFullDate(config.effectiveDate)}부터 `;
    if (config.salaryType === "fixed") {
      return `${effectiveLabel}고정급 ${formatWon(config.monthlySalary)}`;
    }
    return `${effectiveLabel}평일 ${formatWon(config.weekdayHourlyRate)}, 주말/공휴일 ${formatWon(config.weekendHourlyRate)}`;
  }

  function workBreakdownText(stats) {
    const parts = [];
    if (stats.tenCount) parts.push(`10-10 ${stats.tenCount}`);
    if (stats.eightCount) parts.push(`10-8 ${stats.eightCount}`);
    if (stats.staffCount) parts.push(`직원 ${stats.staffCount}`);
    return parts.length ? parts.join(" · ") : "근무 없음";
  }

  function getRequestStatusText(status, type = "swap") {
    const approvedText = type === "leave" ? "처리완료" : "승인완료";
    return {
      pending: "승인대기",
      approved: approvedText,
      rejected: "거절",
      cancelled: "취소",
    }[status] || status;
  }

  function getRowValue(row, name) {
    return row.querySelector(`[name="${name}"]`)?.value || "";
  }

  function showToast(message) {
    toast = message;
    render();
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast = "";
      app.querySelector(".toast")?.remove();
    }, 2800);
  }

  function requestTodayFocus() {
    shouldFocusTodayAfterRender = true;
  }

  function focusTodayAfterCalendarRender() {
    if (!shouldFocusTodayAfterRender || currentTab !== "calendar" || monthCursor !== getKoreaMonthKey()) return;
    shouldFocusTodayAfterRender = false;
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        const todayCell = app.querySelector(`[data-date="${getKoreaDateString()}"]`);
        if (!todayCell) return;
        const topbarHeight = app.querySelector(".topbar")?.getBoundingClientRect().height || 0;
        const calendarHeadHeight = app.querySelector(".calendar-sticky-head")?.getBoundingClientRect().height || 0;
        const targetTop = todayCell.getBoundingClientRect().top + window.scrollY;
        const offset = topbarHeight + calendarHeadHeight + 10;
        window.scrollTo({ top: Math.max(0, targetTop - offset), behavior: "auto" });
      });
    });
  }

  function sortSchedules(a, b) {
    const dateOrder = a.date.localeCompare(b.date);
    if (dateOrder !== 0) return dateOrder;
    return getShiftSortIndex(a.shiftType) - getShiftSortIndex(b.shiftType);
  }

  function sortSchedulesByMonthlyPay(a, b, monthKey) {
    const shiftOrder = getShiftSortIndex(a.shiftType) - getShiftSortIndex(b.shiftType);
    if (shiftOrder !== 0) return shiftOrder;
    return sortEmployeeIdsByMonthlyPay(a.pharmacistId, b.pharmacistId, monthKey);
  }

  function getShiftSortIndex(shiftType) {
    const index = SHIFT_ORDER.indexOf(shiftType);
    return index >= 0 ? index : SHIFT_ORDER.length;
  }

  function sortStaffSchedulesByCalendarOrder(a, b) {
    const priority = {
      "emp-subin": 0,
      "emp-hyojin": 1,
      "emp-sohyun": 2,
      "emp-yuri": 3,
    };
    const priorityOrder = (priority[a.staffId] ?? 99) - (priority[b.staffId] ?? 99);
    if (priorityOrder !== 0) return priorityOrder;
    const left = getEmployee(a.staffId)?.name || "";
    const right = getEmployee(b.staffId)?.name || "";
    return left.localeCompare(right, "ko");
  }

  function sortEmployeeIdsByMonthlyPay(leftId, rightId, monthKey) {
    const payOrder = getMonthlyPay(rightId, monthKey) - getMonthlyPay(leftId, monthKey);
    if (payOrder !== 0) return payOrder;
    const left = getEmployee(leftId)?.name || "";
    const right = getEmployee(rightId)?.name || "";
    return left.localeCompare(right, "ko");
  }

  function getMonthlyPay(employeeId, monthKey) {
    const cacheKey = `${monthKey}:${employeeId}`;
    if (!monthlyPayCache.has(cacheKey)) {
      monthlyPayCache.set(cacheKey, getSalaryStats(employeeId, monthKey).totalPay);
    }
    return monthlyPayCache.get(cacheKey);
  }

  function sortAssignments(a, b) {
    const dateOrder = a.date.localeCompare(b.date);
    if (dateOrder !== 0) return dateOrder;
    const order = { "10pm": 0, "8pm": 1, staff: 2 };
    const typeOrder = (order[a.shiftType] ?? 9) - (order[b.shiftType] ?? 9);
    if (typeOrder !== 0) return typeOrder;
    const left = getEmployee(a.personId)?.name || "";
    const right = getEmployee(b.personId)?.name || "";
    return left.localeCompare(right, "ko");
  }

  function sortRecent(a, b) {
    const left = getRequestRecentTime(a);
    const right = getRequestRecentTime(b);
    return right.localeCompare(left);
  }

  function getRequestRecentTime(request) {
    return [request?.approvedAt, request?.rejectedAt, request?.cancelledAt, request?.createdAt].filter(Boolean).sort().at(-1) || "";
  }

  // 근무 변경 목록을 '근무 날짜가 가까운 순(가장 이른 날짜가 맨 위)'으로 정렬한다.
  function getRequestPrimaryWorkDate(request) {
    const dates = getRequestWorkDates(request);
    if (dates.length) return dates.slice().sort()[0];
    return "9999-99-99"; // 근무 날짜가 없거나 그 근무가 삭제된 요청은 맨 아래로 보낸다.
  }

  function sortByWorkDateAsc(a, b) {
    const left = getRequestPrimaryWorkDate(a);
    const right = getRequestPrimaryWorkDate(b);
    if (left === right) return sortRecent(a, b);
    return left.localeCompare(right);
  }

  function getKoreaDateParts() {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Seoul",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date());
    const map = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return {
      year: Number(map.year),
      month: Number(map.month),
      day: Number(map.day),
    };
  }

  function getKoreaDateString() {
    const { year, month, day } = getKoreaDateParts();
    return toDateString(year, month, day);
  }

  function getKoreaMonthKey() {
    const { year, month } = getKoreaDateParts();
    return `${year}-${pad(month)}`;
  }

  function getMonthEndDate(monthKey) {
    const [year, month] = monthKey.split("-").map(Number);
    return `${monthKey}-${pad(getDaysInMonth(year, month))}`;
  }

  function isDateString(value) {
    return /^\d{4}-\d{2}-\d{2}$/.test(value || "");
  }

  function canManageOverseasSchedule(user) {
    return Boolean(user && ["admin", "pharmacist"].includes(user.role));
  }

  function getOverseasSchedulesForMonth(monthKey) {
    const monthStart = `${monthKey}-01`;
    const monthEnd = getMonthEndDate(monthKey);
    return normalizeOverseasSchedules(db.overseasSchedules)
      .filter((schedule) => schedule.startDate <= monthEnd && schedule.endDate >= monthStart)
      .sort((a, b) => a.startDate.localeCompare(b.startDate) || a.endDate.localeCompare(b.endDate));
  }

  function getOverseasSchedulesForEmployee(employeeId, monthKey) {
    return getOverseasSchedulesForMonth(monthKey).filter((schedule) => schedule.employeeId === employeeId);
  }

  function getOverseasRangeLabel(schedule) {
    if (!schedule) return "";
    if (schedule.startDate === schedule.endDate) return formatFullDate(schedule.startDate);
    return `${formatFullDate(schedule.startDate)} ~ ${formatFullDate(schedule.endDate)}`;
  }

  function toDateString(year, month, day) {
    return `${year}-${pad(month)}-${pad(day)}`;
  }

  function getDaysInMonth(year, month) {
    return new Date(Date.UTC(year, month, 0)).getUTCDate();
  }

  function getWeekday(year, month, day) {
    return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  }

  function isWeekendDate(date) {
    const [year, month, day] = date.split("-").map(Number);
    const weekday = getWeekday(year, month, day);
    return weekday === 0 || weekday === 6 || Boolean(getHoliday(date));
  }

  function shiftMonth(monthKey, amount) {
    const [year, month] = monthKey.split("-").map(Number);
    const shifted = new Date(Date.UTC(year, month - 1 + amount, 1));
    return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}`;
  }

  function formatDate(date) {
    if (!date) return "";
    const [, month, day] = date.split("-");
    return `${Number(month)}월 ${Number(day)}일`;
  }

  function formatFullDate(date) {
    if (!date) return "";
    const [year, month, day] = date.split("-");
    return `${year}년 ${Number(month)}월 ${Number(day)}일`;
  }

  function formatDateTime(iso) {
    if (!iso) return "";
    return new Intl.DateTimeFormat("ko-KR", {
      timeZone: "Asia/Seoul",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(iso));
  }

  function minDate(...dates) {
    const validDates = dates.filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date || "")).sort();
    return validDates[0] || "";
  }

  function formatWon(value) {
    return `${new Intl.NumberFormat("ko-KR").format(Number(value || 0))}원`;
  }

  function pad(value) {
    return String(value).padStart(2, "0");
  }

  function nowIso() {
    return new Date().toISOString();
  }

  function makeId(prefix) {
    if (window.crypto?.randomUUID) return `${prefix}-${window.crypto.randomUUID()}`;
    return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }


  function escapeHtml(value) {
    return String(value ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#039;");
  }

  function escapeAttr(value) {
    return escapeHtml(value).replaceAll("`", "&#096;");
  }

  function cssEscape(value) {
    if (window.CSS?.escape) return window.CSS.escape(value);
    return String(value).replace(/["\\]/g, "\\$&");
  }

  function iconCalendar() {
    return `
      <svg class="tab-icon" viewBox="0 0 24 24" aria-hidden="true">
        <path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M7 3v3M17 3v3M4 9h16M5 5h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Z"/>
      </svg>
    `;
  }

  function iconSwap() {
    return `
      <svg class="tab-icon" viewBox="0 0 24 24" aria-hidden="true">
        <path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M7 7h11l-3-3M17 17H6l3 3M18 7l-4 4M6 17l4-4"/>
      </svg>
    `;
  }

  function iconWallet() {
    return `
      <svg class="tab-icon" viewBox="0 0 24 24" aria-hidden="true">
        <path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M4 7h16v12H4zM4 7l3-3h10l3 3M16 13h2"/>
      </svg>
    `;
  }

  function iconSettings() {
    return `
      <svg class="tab-icon" viewBox="0 0 24 24" aria-hidden="true">
        <path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM4 12h2M18 12h2M12 4v2M12 18v2M5.6 5.6 7 7M17 17l1.4 1.4M18.4 5.6 17 7M7 17l-1.4 1.4"/>
      </svg>
    `;
  }
})();
