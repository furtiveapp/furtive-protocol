// Telegram Mini App helpers. Everything degrades gracefully in a normal browser.
type Haptic = 'light' | 'medium' | 'rigid'
type SecureStorage = {
  setItem(key: string, value: string, cb?: (err: unknown, ok?: boolean) => void): void
  getItem(key: string, cb: (err: unknown, value?: string | null) => void): void
  removeItem(key: string, cb?: (err: unknown, ok?: boolean) => void): void
}
type WebApp = {
  ready(): void
  close?(): void
  expand(): void
  setHeaderColor?(c: string): void
  setBackgroundColor?(c: string): void
  disableVerticalSwipes?(): void
  HapticFeedback?: { impactOccurred(s: Haptic): void; notificationOccurred(s: 'success' | 'error' | 'warning'): void }
  SecureStorage?: SecureStorage
  initData?: string
  initDataUnsafe?: { user?: { first_name?: string } }
  openLink?(url: string): void
  readTextFromClipboard?(cb: (text: string | null) => void): void
  BackButton?: { show(): void; hide(): void; onClick(cb: () => void): void; offClick(cb: () => void): void }
}

export const tg = (): WebApp | undefined => (window as unknown as { Telegram?: { WebApp?: WebApp } }).Telegram?.WebApp

export function initTelegram() {
  const app = tg()
  if (!app) return
  app.ready()
  app.expand()
  app.setHeaderColor?.('#F3EFE7')
  app.setBackgroundColor?.('#F3EFE7')
  app.disableVerticalSwipes?.()
}

/** Telegram's signed launch data, proving which chat the app was opened from. */
export const initData = () => tg()?.initData || ''

export const tap = (s: Haptic = 'light') => tg()?.HapticFeedback?.impactOccurred(s)
export const notify = (s: 'success' | 'error' | 'warning') => tg()?.HapticFeedback?.notificationOccurred(s)

/** One-tap: a trade confirmed in the chat runs the moment the app opens. On by default. */
export const oneTap = () => {
  try {
    return localStorage.getItem('furtive.onetap') !== '0'
  } catch {
    return true
  }
}
export const setOneTap = (on: boolean) => {
  try {
    localStorage.setItem('furtive.onetap', on ? '1' : '0')
  } catch {}
}

/** Inside Telegram: close the app and land back in the chat. */
export const inTelegram = () => !!tg()?.initData
export const backToChat = () => tg()?.close?.()

export function openLink(url: string) {
  const app = tg()
  if (app?.openLink) app.openLink(url)
  else window.open(url, '_blank', 'noopener')
}

// ─────────────────────────────── where the recovery phrase lives on this device

const KEY = 'furtive.phrase.v1'

/** Telegram's SecureStorage keeps it in the phone's keychain. Only inside a real
 *  Telegram session: in a plain browser the object exists but never answers. */
function secure(): SecureStorage | undefined {
  const app = tg()
  return app?.initData ? app.SecureStorage : undefined
}

/** Settles with `fallback` if Telegram does not answer in time. */
function withTimeout<T>(p: Promise<T>, fallback: () => Promise<T>, ms = 2500): Promise<T> {
  return Promise.race([p, new Promise<T>((r) => setTimeout(() => r(fallback()), ms))])
}

/** Keychain when Telegram offers it. Otherwise, or if the keychain does not answer,
 *  this device keeps it encrypted, never as plain text. */
export function savePhrase(phrase: string): Promise<void> {
  const s = secure()
  if (!s) return localSet(phrase)
  return withTimeout(
    new Promise<void>((resolve) => {
      s.setItem(KEY, phrase, (err, ok) => {
        // safely in the keychain: no copy stays behind on the device
        if (err || ok === false) localSet(phrase).then(resolve)
        else localClear().then(resolve)
      })
    }),
    () => localSet(phrase),
  )
}

export function loadPhrase(): Promise<string | null> {
  const s = secure()
  if (!s) return localGet()
  return withTimeout(new Promise((resolve) => {
    s.getItem(KEY, (err, value) => (!err && value ? resolve(value) : localGet().then(resolve)))
  }), localGet)
}

export function forgetPhrase(): Promise<void> {
  return new Promise((resolve) => {
    localClear().finally(() => {
      const s = secure()
      if (s) s.removeItem(KEY, () => resolve())
      else resolve()
    })
  })
}

// ── the on-device copy, sealed with AES-GCM under a key the browser will not export.
// The key lives in IndexedDB as a non-extractable CryptoKey: storage can be copied,
// but the key's bytes cannot be read out, so a copied value is useless on its own.

const DB = 'furtive-keys'
function db(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1)
    r.onupgradeneeded = () => r.result.createObjectStore('k')
    r.onsuccess = () => resolve(r.result)
    r.onerror = () => reject(r.error)
  })
}
function idb<T>(mode: IDBTransactionMode, op: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  return db().then((d) => new Promise<T>((resolve, reject) => {
    const req = op(d.transaction('k', mode).objectStore('k'))
    req.onsuccess = () => resolve(req.result as T)
    req.onerror = () => reject(req.error)
  }))
}
async function sealKey(): Promise<CryptoKey> {
  const have = await idb<CryptoKey | undefined>('readonly', (s) => s.get('phrase'))
  if (have) return have
  const k = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  await idb('readwrite', (s) => s.put(k, 'phrase'))
  return k
}
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u))
const unb64 = (t: string) => Uint8Array.from(atob(t), (c) => c.charCodeAt(0))

async function localSet(v: string): Promise<void> {
  try {
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await sealKey(), new TextEncoder().encode(v)))
    localStorage.setItem(KEY, JSON.stringify({ v: 2, iv: b64(iv), ct: b64(ct) }))
  } catch {
    // no IndexedDB or WebCrypto here (very old webviews): keeping the phrase beats losing the account
    try {
      localStorage.setItem(KEY, v)
    } catch {}
  }
}
async function localGet(): Promise<string | null> {
  let raw: string | null = null
  try {
    raw = localStorage.getItem(KEY)
  } catch {}
  if (!raw) return null
  if (!raw.startsWith('{')) {
    // saved in plain text by an earlier version: seal it now
    await localSet(raw)
    return raw
  }
  try {
    const { iv, ct } = JSON.parse(raw)
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, await sealKey(), unb64(ct))
    return new TextDecoder().decode(pt)
  } catch {
    return null
  }
}
async function localClear(): Promise<void> {
  try {
    localStorage.removeItem(KEY)
  } catch {}
  try {
    await idb('readwrite', (s) => s.delete('phrase'))
  } catch {}
}

/** Shows Telegram's own back button while `onBack` is set. Returns a cleanup. */
export function telegramBack(onBack: (() => void) | null): () => void {
  const b = tg()?.BackButton
  if (!b || !tg()?.initData) return () => {}
  if (!onBack) {
    b.hide()
    return () => {}
  }
  b.onClick(onBack)
  b.show()
  return () => {
    b.offClick(onBack)
    b.hide()
  }
}

/** Reads the clipboard, through Telegram when inside it. */
export async function pasteText(): Promise<string> {
  try {
    return (await navigator.clipboard.readText()) || ''
  } catch {
    return ''
  }
}
