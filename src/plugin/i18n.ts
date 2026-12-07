import * as obsidian from "obsidian";

const en = {
  conflictLabel: "conflict",
  ribbonSync: "Sync now",
  cmdSyncNow: "Sync now",
  cmdShowStatus: "Show sync status",
  cmdRepair: "Repair sync (no deletions, differences kept as copies)",
  cmdApproveDeletes: "Apply held-back deletions",
  cmdCopyLog: "Copy diagnostic log",
  noData: "No data yet",
  repairTitle: "Repair sync",
  repairBody:
    "All files are compared without history. Nothing is deleted or overwritten: differences are saved as conflict copies.",
  repairYes: "Repair",
  cancel: "Cancel",
  logCopied: "Log copied (the token is never included)",
  needRepo: "Set the repository and token in the settings",
  needDevice: "Set the device name in the settings",
  massDeleteTitle: "Many deletions at once",
  massDeleteBody: (local: number, remote: number) =>
    `This sync would delete ${local} files on this device and ${remote} on GitHub. Files deleted here go to the Obsidian trash. Continue?`,
  delete: "Delete",
  hold: "Hold back",
  deletesHeld:
    "Deletions held back. Everything else keeps syncing. Use the command “Apply held-back deletions” to run them.",
  noticeConflict: (n: number, list: string) => `conflict: kept the other version next to the note (${n}: ${list})`,
  noticeHeld: "deletions held back, waiting for confirmation",
  noticeErrors: (list: string) => `errors: ${list}`,
  noticeRepair: "repair mode: nothing was deleted or overwritten",
  tokenInvalid: "The token expired or is invalid",
  statusIdle: (t: string) => `Sync ✓ ${t}`,
  statusSyncing: "Sync ↻",
  statusPending: "Sync • changes waiting",
  statusOffline: "Sync offline",
  statusError: "Sync !",
  statusPaused: (min: number) => `Sync ⏸ GitHub limit (${min} min)`,
  statusOff: "Sync off",
  // settings
  settingsIntro:
    "Sync this vault with a private GitHub repository through the GitHub API. The token stays on this device and never reaches the repository.",
  enabledName: "Enabled",
  enabledDesc: "Automatic sync. Turn off while changing the settings below.",
  ownerName: "Repository owner",
  ownerDesc: "Your GitHub user or organization name",
  repoName: "Repository",
  branchName: "Branch",
  tokenName: "GitHub token",
  tokenDesc: "Fine-grained token for this repository only, with Contents: Read and write.",
  deviceName: "Device name",
  deviceDesc: "Required and different on each device, for example phone or laptop. Shown in the change history.",
  pollName: "Check for changes every (seconds)",
  pollDesc: "Only while Obsidian is open. Default 10.",
  pluginCodeName: "Sync other plugins' code",
  pluginCodeDesc: "Plugin settings (data.json) always sync. Plugin code (main.js, styles.css) only when this is on.",
  excludesName: "Exclusions for this device only",
  excludesDesc: ".gitignore syntax, one rule per line, for example .obsidian/appearance.json",
  // sign-in
  accountName: "GitHub account",
  signedInAs: (login: string) => `Signed in as ${login}.`,
  signedOutDesc: "Sign in with GitHub. Access is limited to the repositories you choose when installing the app.",
  signIn: "Sign in with GitHub",
  signOut: "Sign out",
  signInTitle: "Sign in with GitHub",
  signInStep1: "1. Copy this code:",
  signInStep2: "2. Open GitHub, paste the code and approve.",
  copyAndOpen: "Copy code and open GitHub",
  waiting: "Waiting for approval on GitHub…",
  signedInNotice: (login: string) => `Signed in as ${login}`,
  signInFailed: (msg: string) => `Sign-in failed: ${msg}`,
  signInAgain: "Sign in again in the plugin settings",
  repoPickName: "Repository",
  repoPickDesc: "Repositories the app can access. Add more on GitHub, then refresh.",
  repoPickNone: "— choose a repository —",
  repoLoading: "Loading…",
  refresh: "Refresh",
  addRepo: "Add repository",
  manualTokenName: "Manual token (advanced)",
  manualTokenDesc: "Used only when you are not signed in. Fine-grained token for one repository, Contents: Read and write.",
};

type Strings = typeof en;

const pl: Strings = {
  conflictLabel: "konflikt",
  ribbonSync: "Synchronizuj teraz",
  cmdSyncNow: "Synchronizuj teraz",
  cmdShowStatus: "Pokaż stan synchronizacji",
  cmdRepair: "Napraw synchronizację (bez usuwania, różnice jako kopie)",
  cmdApproveDeletes: "Wykonaj wstrzymane usunięcia",
  cmdCopyLog: "Kopiuj dziennik diagnostyczny",
  noData: "Brak danych",
  repairTitle: "Naprawa synchronizacji",
  repairBody:
    "Porównuję wszystkie pliki bez historii. Nic nie zostanie usunięte ani nadpisane: różnice zapiszą się jako kopie konfliktowe.",
  repairYes: "Napraw",
  cancel: "Anuluj",
  logCopied: "Dziennik skopiowany (bez tokena)",
  needRepo: "Uzupełnij repozytorium i token w ustawieniach",
  needDevice: "Ustaw nazwę urządzenia w ustawieniach",
  massDeleteTitle: "Dużo usunięć naraz",
  massDeleteBody: (local, remote) =>
    `Synchronizacja chce usunąć ${local} plików na tym urządzeniu i ${remote} na GitHubie. Usunięte tu pliki trafią do kosza Obsidiana. Zatwierdzić?`,
  delete: "Usuń",
  hold: "Wstrzymaj",
  deletesHeld:
    "Usunięcia wstrzymane. Reszta zmian dalej się synchronizuje. Komenda „Wykonaj wstrzymane usunięcia” je wykona.",
  noticeConflict: (n, list) => `konflikt: druga wersja zapisana obok notatki (${n}: ${list})`,
  noticeHeld: "usunięcia wstrzymane do potwierdzenia",
  noticeErrors: (list) => `błędy: ${list}`,
  noticeRepair: "tryb naprawy: nic nie usunięto ani nie nadpisano",
  tokenInvalid: "Token wygasł albo jest nieprawidłowy",
  statusIdle: (t) => `Sync ✓ ${t}`,
  statusSyncing: "Sync ↻",
  statusPending: "Sync • zmiany czekają",
  statusOffline: "Sync offline",
  statusError: "Sync !",
  statusPaused: (min) => `Sync ⏸ limit GitHuba (${min} min)`,
  statusOff: "Sync wyłączona",
  settingsIntro:
    "Synchronizacja vaulta z prywatnym repozytorium GitHub przez API. Token zostaje tylko na tym urządzeniu i nigdy nie trafia do repozytorium.",
  enabledName: "Włączona",
  enabledDesc: "Automatyczna synchronizacja. Wyłącz na czas zmian w ustawieniach poniżej.",
  ownerName: "Właściciel repozytorium",
  ownerDesc: "Nazwa użytkownika albo organizacji na GitHubie",
  repoName: "Repozytorium",
  branchName: "Gałąź",
  tokenName: "Token GitHub",
  tokenDesc: "Token fine-grained tylko do tego repozytorium, uprawnienie Contents: Read and write.",
  deviceName: "Nazwa urządzenia",
  deviceDesc: "Wymagana i różna na każdym urządzeniu, np. telefon albo laptop. Pojawia się w historii zmian.",
  pollName: "Sprawdzanie zmian co (sekundy)",
  pollDesc: "Tylko gdy Obsidian jest otwarty. Domyślnie 10.",
  pluginCodeName: "Synchronizuj kod innych wtyczek",
  pluginCodeDesc: "Ustawienia wtyczek (data.json) synchronizują się zawsze. Kod (main.js, styles.css) tylko po włączeniu.",
  excludesName: "Wyjątki tylko dla tego urządzenia",
  excludesDesc: "Składnia .gitignore, jedna reguła na linię, np. .obsidian/appearance.json",
  accountName: "Konto GitHub",
  signedInAs: (login) => `Zalogowano jako ${login}.`,
  signedOutDesc: "Zaloguj się przez GitHub. Dostęp obejmuje tylko repozytoria wybrane przy instalacji aplikacji.",
  signIn: "Zaloguj przez GitHub",
  signOut: "Wyloguj",
  signInTitle: "Logowanie przez GitHub",
  signInStep1: "1. Skopiuj ten kod:",
  signInStep2: "2. Otwórz GitHuba, wklej kod i zatwierdź.",
  copyAndOpen: "Kopiuj kod i otwórz GitHuba",
  waiting: "Czekam na zatwierdzenie na GitHubie…",
  signedInNotice: (login) => `Zalogowano jako ${login}`,
  signInFailed: (msg) => `Logowanie nie powiodło się: ${msg}`,
  signInAgain: "Zaloguj się ponownie w ustawieniach wtyczki",
  repoPickName: "Repozytorium",
  repoPickDesc: "Repozytoria, do których aplikacja ma dostęp. Kolejne dodasz na GitHubie, potem odśwież.",
  repoPickNone: "— wybierz repozytorium —",
  repoLoading: "Wczytywanie…",
  refresh: "Odśwież",
  addRepo: "Dodaj repozytorium",
  manualTokenName: "Token ręczny (zaawansowane)",
  manualTokenDesc: "Używany tylko, gdy nie jesteś zalogowany. Token fine-grained do jednego repozytorium, Contents: Read and write.",
};

function currentLanguage(): string {
  // getLanguage() exists since Obsidian 1.8.7; older versions keep it in localStorage
  const api = (obsidian as { getLanguage?: () => string }).getLanguage;
  try {
    if (typeof api === "function") return api();
  } catch {
    /* fall through */
  }
  try {
    return window.localStorage.getItem("language") ?? "en";
  } catch {
    return "en";
  }
}

export function t(): Strings {
  return currentLanguage().toLowerCase().startsWith("pl") ? pl : en;
}
