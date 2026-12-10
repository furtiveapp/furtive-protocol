// Installing Furtive as an app on a phone or computer, outside Telegram.
// Chrome, Edge and Android offer a real install prompt; Safari on iPhone and iPad only
// installs from its Share menu; inside Telegram there is nothing to install, so the
// app opens itself in the browser.
import { useEffect, useState } from 'react'
import { inTelegram } from './telegram'

type PromptEvent = Event & { prompt(): Promise<void>; userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }> }

let deferred: PromptEvent | null = null
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((f) => f())

export const APP_URL = 'https://app.furtive.app'

export const isInstalled = () =>
  typeof window !== 'undefined' &&
  (window.matchMedia?.('(display-mode: standalone)').matches || (navigator as unknown as { standalone?: boolean }).standalone === true)

const isIos = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)

/** Called once at start-up, before React renders, so the browser's prompt is never missed. */
export function initInstall() {
  if (typeof window === 'undefined' || inTelegram()) return
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault()
    deferred = e as PromptEvent
    emit()
  })
  window.addEventListener('appinstalled', () => {
    deferred = null
    emit()
  })
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}))
  }
  // An installed app keeps its storage: ask the browser not to clear it under pressure.
  navigator.storage?.persist?.().catch(() => {})
}

export type InstallWay = 'installed' | 'telegram' | 'prompt' | 'ios' | 'menu'

export function useInstall(): { way: InstallWay; install: () => Promise<boolean> } {
  const [, rerender] = useState(0)
  useEffect(() => {
    const f = () => rerender((n) => n + 1)
    listeners.add(f)
    return () => void listeners.delete(f)
  }, [])
  const way: InstallWay = isInstalled() ? 'installed' : inTelegram() ? 'telegram' : deferred ? 'prompt' : isIos() ? 'ios' : 'menu'
  const install = async () => {
    if (!deferred) return false
    const d = deferred
    deferred = null
    await d.prompt()
    const { outcome } = await d.userChoice
    emit()
    return outcome === 'accepted'
  }
  return { way, install }
}
