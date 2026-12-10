import { describe, it, expect } from 'vitest'
import { alertParams, templateParam } from '@/notify/replyAlerts'

describe('WhatsApp reply alerts — the four template values', () => {
  it('names the company, the page, what they said and the conversation', () => {
    expect(
      alertParams({
        targetHandle: 'crocsindia',
        targetName: 'Crocs India',
        senderHandle: 'bollywoodchronicle',
        replyText: 'Hi, please share your rate card',
        threadUrl: 'https://www.instagram.com/direct/t/123/',
      }),
    ).toEqual(['Crocs India (@crocsindia)', '@bollywoodchronicle', 'Hi, please share your rate card', 'https://www.instagram.com/direct/t/123/'])
  })

  it('a display name that is only the handle is not repeated', () => {
    expect(alertParams({ targetHandle: 'tips', targetName: 'tips', senderHandle: 'a', replyText: 'x', threadUrl: null })[0]).toBe('@tips')
  })

  it('a reply with no text says so, and a missing thread falls back to the profile', () => {
    const p = alertParams({ targetHandle: 'zee5', targetName: null, senderHandle: 'a', replyText: null, threadUrl: null })
    expect(p[2]).toMatch(/no text/)
    expect(p[3]).toBe('https://www.instagram.com/zee5/')
  })

  it('a template value never carries newlines, tabs or a run of spaces, and is bounded', () => {
    const v = templateParam('line one\nline two\t\ttab      spaces', 700)
    expect(v).not.toMatch(/[\n\t]/)
    expect(v).not.toMatch(/ {4,}/)
    expect(templateParam('x'.repeat(2000), 700).length).toBe(700)
    expect(templateParam('   ')).toBe('-')
  })
})
