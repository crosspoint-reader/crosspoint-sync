// For tests of native sheets: mock '@tauri-apps/api/core' with { invoke } from here.
import { act } from '@testing-library/react'
import { vi } from 'vitest'

export const invoke = vi.fn(async (command) => command === 'list_imports' ? [] : undefined)
export const sheets = () => invoke.mock.calls.filter(([name]) => name === 'present_sheet').map(([, args]) => JSON.parse(args.sheet))
export const sheet = () => sheets().at(-1)
export const row = (id) => sheet().rows.find((r) => r.id === id)
export const dismissed = () => invoke.mock.calls.filter(([name]) => name === 'dismiss_sheet').map(([, args]) => args.id)
// What NativeSheet.swift sends: fire('onField', 'title', 'New')
export const fire = (on, row, value, id = sheet().id) => act(() => { window.dispatchEvent(new CustomEvent('crosspoint-sheet', { detail: { id, on, row, value } })) })
export const setNative = (on) => document.documentElement.classList.toggle('native-sheets', on)
