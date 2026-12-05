// The privacy check before money leaves the pool. Amounts and times are public at
// both ends: a deposit of 0.25 ETH followed minutes later by a send of 0.25 ETH lets
// anyone watching link the two, however private the pool is in between. This looks
// at what this phone did (it never leaves the device) and says what would give you away.

export type PrivacyRisk = { kind: 'own-address' | 'same-amount' | 'too-soon'; title: string; detail: string }

type Add = { amount: bigint; at: number }

const MIN = 60_000
const SOON = 30 * MIN // a send this soon after adding funds is easy to pair with it
const WINDOW = 7 * 24 * 60 * MIN // deposits older than a week are lost in the crowd
const CLOSE_BPS = 50n // within 0.5% counts as the same amount

const ago = (ms: number) => {
  const m = Math.max(1, Math.round(ms / MIN))
  return m < 60 ? `${m} minute${m === 1 ? '' : 's'}` : `${Math.round(m / 60)} hour${Math.round(m / 60) === 1 ? '' : 's'}`
}

export function privacyCheck(o: { amount: bigint | null; to: string; depositAddress: string; adds: Add[]; now?: number }): PrivacyRisk[] {
  const now = o.now ?? Date.now()
  const risks: PrivacyRisk[] = []
  if (o.to && o.to.toLowerCase() === o.depositAddress.toLowerCase())
    risks.push({ kind: 'own-address', title: 'This is your own deposit address', detail: 'Funds sent here can be linked straight back to you. Use a fresh wallet instead.' })

  const recent = o.adds.filter((a) => now - a.at < WINDOW && a.amount > 0n)
  const amount = o.amount
  if (amount && amount > 0n) {
    const match = recent.find((a) => {
      const diff = a.amount > amount ? a.amount - amount : amount - a.amount
      return diff * 10_000n <= a.amount * CLOSE_BPS
    })
    if (match)
      risks.push({ kind: 'same-amount', title: 'This matches an amount you added', detail: `You added the same amount ${ago(now - match.at)} ago. Anyone watching can pair the two. Send a different amount, or split it into a few sends.` })
  }
  const last = recent.reduce((m, a) => Math.max(m, a.at), 0)
  if (last && now - last < SOON)
    risks.push({ kind: 'too-soon', title: 'You added funds very recently', detail: `Your last deposit was ${ago(now - last)} ago. Waiting a while before sending makes the two much harder to connect.` })
  return risks
}
