/**
 * QAirgap — Watch network settings persistence (localStorage-backed).
 *
 * The Watch app is a standalone single-file HTML (no extension APIs), so network
 * settings live in localStorage under a versioned key. Zero secrets — only public
 * RPC URLs and the network preset selection.
 */
import {
  LOCAL_TESTNET_PRESET,
  MAINNET_PRESET,
  type NetworkPresetId,
  type QAirgapNetworkSettings,
} from './rpc-client'

export const NETWORK_SETTINGS_STORAGE_KEY = 'qairgap.network.settings.v1'

export function defaultSettings(): QAirgapNetworkSettings {
  return { ...MAINNET_PRESET, fallbackRpcUrls: [...MAINNET_PRESET.fallbackRpcUrls] }
}

export function presetFor(id: NetworkPresetId): QAirgapNetworkSettings {
  if (id === 'local-testnet') {
    return { ...LOCAL_TESTNET_PRESET, fallbackRpcUrls: [...LOCAL_TESTNET_PRESET.fallbackRpcUrls] }
  }
  if (id === 'mainnet') return defaultSettings()
  return defaultSettings()
}

interface StoredSettings {
  preset?: NetworkPresetId
  networkLabel?: string
  primaryRpcUrl?: string
  fallbackRpcUrls?: string[]
  tickOffset?: number
}

/**
 * Loads saved settings, merged over the mainnet default. Unknown/corrupt payloads
 * fall back to defaults silently (Watch must never white-screen on bad localStorage).
 */
export function loadSettings(): QAirgapNetworkSettings {
  try {
    const raw = globalThis.localStorage?.getItem(NETWORK_SETTINGS_STORAGE_KEY)
    if (!raw) return defaultSettings()
    const parsed = JSON.parse(raw) as StoredSettings
    const base = defaultSettings()
    const preset: NetworkPresetId =
      parsed.preset === 'local-testnet' || parsed.preset === 'custom' || parsed.preset === 'mainnet'
        ? parsed.preset
        : 'mainnet'
    const primaryRpcUrl =
      typeof parsed.primaryRpcUrl === 'string' && parsed.primaryRpcUrl.trim()
        ? parsed.primaryRpcUrl.trim()
        : base.primaryRpcUrl
    const fallbackRpcUrls = Array.isArray(parsed.fallbackRpcUrls)
      ? parsed.fallbackRpcUrls.filter((u): u is string => typeof u === 'string' && u.trim() !== '')
      : base.fallbackRpcUrls
    const tickOffset =
      typeof parsed.tickOffset === 'number' && Number.isFinite(parsed.tickOffset) && parsed.tickOffset >= 0
        ? Math.trunc(parsed.tickOffset)
        : base.tickOffset
    const networkLabel =
      typeof parsed.networkLabel === 'string' && parsed.networkLabel.trim()
        ? parsed.networkLabel.trim()
        : preset === 'local-testnet'
          ? LOCAL_TESTNET_PRESET.networkLabel
          : base.networkLabel
    return { preset, networkLabel, primaryRpcUrl, fallbackRpcUrls, tickOffset }
  } catch {
    return defaultSettings()
  }
}

export function saveSettings(settings: QAirgapNetworkSettings): void {
  try {
    globalThis.localStorage?.setItem(NETWORK_SETTINGS_STORAGE_KEY, JSON.stringify(settings))
  } catch {
    // localStorage full/blocked (private mode): settings stay in-memory for this session
  }
}