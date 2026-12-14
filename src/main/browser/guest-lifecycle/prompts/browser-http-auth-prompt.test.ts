import { afterEach, describe, expect, it, vi } from 'vitest'
import { assertAgentBrowserPassthroughStaysOnPage } from '../../agent-browser/protocol/agent-browser-passthrough-arguments'
import {
  clearBrowserGuestHttpAuthCredentials,
  setBrowserGuestHttpAuthCredentials
} from './browser-http-auth-credentials'
import { handleBrowserGuestLogin } from './browser-http-auth-prompt'

type NavListener = (
  event: Electron.Event,
  url: string,
  isInPlace: boolean,
  isMainFrame: boolean
) => void

type FakeGuest = {
  id: number
  getURL: () => string
  isDestroyed: () => boolean
  on: (event: string, listener: NavListener) => void
  removeListener: (event: string, listener: NavListener) => void
  once: (event: string, listener: () => void) => void
  emitNavigation: (url: string, isInPlace?: boolean, isMainFrame?: boolean) => void
  emitDestroyed: () => void
}

function createFakeGuest(id: number, initialUrl: string): FakeGuest {
  let url = initialUrl
  const destroyedListeners: (() => void)[] = []
  const navListeners = new Set<NavListener>()
  return {
    id,
    getURL: () => url,
    isDestroyed: () => false,
    on: (event: string, listener: NavListener) => {
      if (event === 'did-start-navigation') {
        navListeners.add(listener)
      }
    },
    removeListener: (event: string, listener: NavListener) => {
      if (event === 'did-start-navigation') {
        navListeners.delete(listener)
      }
    },
    once: (event: string, listener: () => void) => {
      if (event === 'destroyed') {
        destroyedListeners.push(listener)
      }
    },
    emitNavigation: (nextUrl: string, isInPlace = false, isMainFrame = true) => {
      if (isMainFrame) {
        url = nextUrl
      }
      for (const listener of navListeners) {
        listener({} as Electron.Event, nextUrl, isInPlace, isMainFrame)
      }
    },
    emitDestroyed: () => {
      for (const listener of destroyedListeners.splice(0)) {
        listener()
      }
    }
  }
}

function loginDetails(
  url: string,
  overrides: Partial<Electron.AuthenticationResponseDetails> = {}
): Electron.AuthenticationResponseDetails {
  return {
    url,
    responseHeaders: {},
    firstAuthAttempt: true,
    isRequestForNavigation: true,
    ...overrides
  } as Electron.AuthenticationResponseDetails
}

const AUTH_INFO: Electron.AuthInfo = {
  isProxy: false,
  scheme: 'basic',
  host: 'app.example.test',
  port: 443,
  realm: 'Restricted'
}

afterEach(() => {
  clearBrowserGuestHttpAuthCredentials(101)
  clearBrowserGuestHttpAuthCredentials(102)
})

describe('origin-scoped browser guest HTTP auth credentials', () => {
  it('answers same-origin login challenges and never sends credentials to another origin', () => {
    const guest = createFakeGuest(101, 'https://app.example.test/dashboard')
    const result = setBrowserGuestHttpAuthCredentials(
      guest as unknown as Electron.WebContents,
      'alice',
      'secret'
    )
    expect(result).toEqual({ ok: true, origin: 'https://app.example.test' })

    const sameOriginPreventDefault = vi.fn()
    const sameOriginCallback = vi.fn()
    handleBrowserGuestLogin(
      { preventDefault: sameOriginPreventDefault },
      guest as unknown as Electron.WebContents,
      loginDetails('https://app.example.test/api'),
      AUTH_INFO,
      sameOriginCallback
    )
    expect(sameOriginPreventDefault).toHaveBeenCalledTimes(1)
    expect(sameOriginCallback).toHaveBeenCalledWith('alice', 'secret')

    // Cross-origin navigation must not receive the programmed credentials.
    const otherOriginCallback = vi.fn()
    handleBrowserGuestLogin(
      { preventDefault: vi.fn() },
      guest as unknown as Electron.WebContents,
      loginDetails('https://other.example.test/steal'),
      AUTH_INFO,
      otherOriginCallback
    )
    expect(otherOriginCallback).not.toHaveBeenCalledWith('alice', 'secret')

    // Cross-origin subresource must not receive the programmed credentials.
    const subresourcePreventDefault = vi.fn()
    const subresourceCallback = vi.fn()
    handleBrowserGuestLogin(
      { preventDefault: subresourcePreventDefault },
      guest as unknown as Electron.WebContents,
      loginDetails('https://other.example.test/img.png', { isRequestForNavigation: false }),
      AUTH_INFO,
      subresourceCallback
    )
    expect(subresourcePreventDefault).not.toHaveBeenCalled()
    expect(subresourceCallback).not.toHaveBeenCalled()
  })

  it('locks blank-tab credentials to the first top-level navigation origin, not a later challenge', () => {
    const guest = createFakeGuest(102, 'about:blank')
    expect(
      setBrowserGuestHttpAuthCredentials(guest as unknown as Electron.WebContents, 'bob', 'pw')
    ).toEqual({ ok: true, origin: null })

    // First navigation to a public landing page locks the origin to first.example.test.
    guest.emitNavigation('https://first.example.test/landing')

    // Same-origin subresource challenge on first.example.test succeeds.
    const subresourceCallback = vi.fn()
    handleBrowserGuestLogin(
      { preventDefault: vi.fn() },
      guest as unknown as Electron.WebContents,
      loginDetails('https://first.example.test/api', { isRequestForNavigation: false }),
      AUTH_INFO,
      subresourceCallback
    )
    expect(subresourceCallback).toHaveBeenCalledWith('bob', 'pw')

    // Retry on the same origin must not loop infinitely.
    const retryCallback = vi.fn()
    handleBrowserGuestLogin(
      { preventDefault: vi.fn() },
      guest as unknown as Electron.WebContents,
      loginDetails('https://first.example.test/api', { firstAuthAttempt: false }),
      AUTH_INFO,
      retryCallback
    )
    expect(retryCallback).not.toHaveBeenCalledWith('bob', 'pw')

    // Navigating later to an unrelated protected origin must not receive credentials.
    guest.emitNavigation('https://second.example.test/protected')
    const secondOriginCallback = vi.fn()
    handleBrowserGuestLogin(
      { preventDefault: vi.fn() },
      guest as unknown as Electron.WebContents,
      loginDetails('https://second.example.test/protected'),
      AUTH_INFO,
      secondOriginCallback
    )
    expect(secondOriginCallback).not.toHaveBeenCalledWith('bob', 'pw')

    // Destroyed listener clears stored credentials.
    guest.emitDestroyed()
    const afterDestroyCallback = vi.fn()
    handleBrowserGuestLogin(
      { preventDefault: vi.fn() },
      guest as unknown as Electron.WebContents,
      loginDetails('https://first.example.test/landing'),
      AUTH_INFO,
      afterDestroyCallback
    )
    expect(afterDestroyCallback).not.toHaveBeenCalledWith('bob', 'pw')
  })

  it('blocks raw agent-browser passthrough for set credentials', () => {
    expect(() =>
      assertAgentBrowserPassthroughStaysOnPage(['set', 'credentials', 'u', 'p'])
    ).toThrow(/set credentials/)
  })
})
