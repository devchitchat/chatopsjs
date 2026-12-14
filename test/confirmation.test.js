import { describe, expect, test } from 'bun:test'
import { Command, Robot } from '../index.js'

function setup(config = {}) {
  const robot = new Robot({ logger: { info() {}, error() {} }, ...config })
  const sent = []
  robot.adapters.add({ name: 'test', send: async (_envelope, message) => sent.push(message) })
  const ran = []
  robot.commands.register(new Command({
    id: 'orders.cancel',
    args: { order: { type: 'string', required: true } },
    confirm: { mode: 'required', message: ({ args }) => `Cancel ${args.order}? (yes/no)` },
    handler: async ctx => { ran.push(ctx.args.order); return { text: `Cancelled ${ctx.args.order}` } }
  }))
  robot.commands.register(new Command({
    id: 'orders.status',
    args: { order: { type: 'string', required: true } },
    handler: async ctx => ({ text: `${ctx.args.order} is paid` })
  }))
  const envelope = (text, extra = {}) => ({ adapter: 'test', text, actor: { id: 'u1', permissions: [] }, channel: { id: 'c1' }, ...extra })
  return { robot, sent, ran, envelope }
}

describe('confirmations', () => {
  test('a new command replaces a pending confirmation, so a later "yes" can\'t run the old one', async () => {
    const { robot, ran, sent, envelope } = setup()
    await robot.receive(envelope('orders.cancel --order TFM-1'))
    await robot.receive(envelope('orders.status --order TFM-2'))
    const result = await robot.receive(envelope('yes'))
    expect(ran).toEqual([])
    expect(result.error.code).toBe('nothing_to_confirm')
    expect(sent.at(-1).text).toBe('Nothing to confirm.')
  })

  test('pending confirmations expire', async () => {
    let now = 1_000_000
    const { robot, ran, envelope } = setup({ confirmationTtlMs: 60_000, now: () => now })
    await robot.receive(envelope('orders.cancel --order TFM-1'))
    now += 61_000
    const result = await robot.receive(envelope('yes'))
    expect(ran).toEqual([])
    expect(result.error.code).toBe('nothing_to_confirm')
  })

  test('"yes" within the time limit runs the command', async () => {
    let now = 1_000_000
    const { robot, ran, envelope } = setup({ confirmationTtlMs: 60_000, now: () => now })
    await robot.receive(envelope('orders.cancel --order TFM-1'))
    now += 30_000
    const result = await robot.receive(envelope('yes'))
    expect(result.ok).toBe(true)
    expect(ran).toEqual(['TFM-1'])
  })

  test('"yes" with nothing pending says so instead of "unknown command"', async () => {
    const { robot, sent, envelope } = setup()
    const result = await robot.receive(envelope('yes'))
    expect(result.error.code).toBe('nothing_to_confirm')
    expect(sent.at(-1).text).toBe('Nothing to confirm.')
  })

  test('confirm.message can be a function of the arguments', async () => {
    const { robot, sent, envelope } = setup()
    await robot.receive(envelope('orders.cancel --order TFM-7'))
    expect(sent.at(-1).text).toBe('Cancel TFM-7? (yes/no)')
  })

  test('confirm.prepare can answer before asking, so impossible actions aren\'t confirmed', async () => {
    const { robot, sent, ran, envelope } = setup()
    robot.commands.register(new Command({
      id: 'refunds.issue',
      args: { order: { type: 'string', required: true } },
      confirm: {
        mode: 'required',
        prepare: async ({ args }) => args.order === 'TFM-9'
          ? { response: { text: 'TFM-9 has nothing left to refund.' } }
          : { message: `Refund ${args.order} ($14.00)? (yes/no)`, state: { amount: 1400 } }
      },
      handler: async ctx => { ran.push([ctx.args.order, ctx.state.prepared.amount]); return { text: 'Refunded' } }
    }))
    const early = await robot.receive(envelope('refunds.issue --order TFM-9'))
    expect(early.error.code).toBe('precondition_failed')
    expect(sent.at(-1).text).toBe('TFM-9 has nothing left to refund.')
    expect((await robot.receive(envelope('yes'))).error.code).toBe('nothing_to_confirm')

    await robot.receive(envelope('refunds.issue --order TFM-3'))
    expect(sent.at(-1).text).toBe('Refund TFM-3 ($14.00)? (yes/no)')
    await robot.receive(envelope('yes'))
    expect(ran).toEqual([['TFM-3', 1400]])
  })
})

describe('commands proposed by a model', () => {
  test('a proposer (e.g. a model) can never confirm', async () => {
    const { robot, ran, envelope } = setup()
    await robot.receive(envelope('orders.cancel --order TFM-1'))
    const result = await robot.receive(envelope('yes', { proposedBy: 'model' }))
    expect(result.error.code).toBe('confirmation_not_allowed')
    expect(ran).toEqual([])
    // The person can still confirm.
    expect((await robot.receive(envelope('yes'))).ok).toBe(true)
  })

  test('confirm mode "proposed" asks only when a command was proposed for the person', async () => {
    const { robot, ran, envelope } = setup()
    robot.commands.register(new Command({
      id: 'downloads.resend',
      args: { order: { type: 'string', required: true } },
      confirm: { mode: 'proposed', message: 'Email the links again? (yes/no)' },
      handler: async ctx => { ran.push(ctx.args.order); return { text: 'Sent' } }
    }))
    expect((await robot.receive(envelope('downloads.resend --order TFM-1'))).ok).toBe(true)
    const proposed = await robot.receive(envelope('downloads.resend --order TFM-2', { proposedBy: 'model' }))
    expect(proposed.error.code).toBe('confirmation_required')
    await robot.receive(envelope('yes'))
    expect(ran).toEqual(['TFM-1', 'TFM-2'])
  })

  test('logs record who proposed the command, the channel and the arguments', async () => {
    const entries = []
    const { robot, envelope } = setup({ logger: { info: e => entries.push(e), error() {} } })
    await robot.receive(envelope('orders.status --order TFM-5', { proposedBy: 'model' }))
    const started = entries.find(e => e.event === 'command.started')
    expect(started).toMatchObject({ commandId: 'orders.status', channelId: 'c1', proposedBy: 'model', args: { order: 'TFM-5' } })
  })
})

describe('argument validation', () => {
  function withArgs(args) {
    const { robot, sent, envelope } = setup()
    const seen = []
    robot.commands.register(new Command({ id: 'refunds.issue', args, handler: async ctx => { seen.push(ctx.args); return { text: 'ok' } } }))
    return { robot, sent, seen, envelope }
  }

  test('number arguments are checked and converted', async () => {
    const { robot, seen, envelope } = withArgs({ amount: { type: 'number', required: true, min: 0.01, max: 35 } })
    expect((await robot.receive(envelope('refunds.issue --amount ten'))).error.errors).toEqual([{ field: 'amount', code: 'invalid_type' }])
    expect((await robot.receive(envelope('refunds.issue --amount 80'))).error.errors).toEqual([{ field: 'amount', code: 'too_large' }])
    expect((await robot.receive(envelope('refunds.issue --amount 12.50'))).ok).toBe(true)
    expect(seen[0].amount).toBe(12.5)
  })

  test('enum and pattern arguments are checked', async () => {
    const { robot, envelope } = withArgs({
      reason: { type: 'string', enum: ['damaged', 'wrong_item'] },
      order: { type: 'string', pattern: /^TFM-\d+$/ }
    })
    expect((await robot.receive(envelope('refunds.issue --reason bored'))).error.errors).toEqual([{ field: 'reason', code: 'not_allowed' }])
    expect((await robot.receive(envelope('refunds.issue --order 1234'))).error.errors).toEqual([{ field: 'order', code: 'invalid_format' }])
    expect((await robot.receive(envelope('refunds.issue --reason damaged --order TFM-1'))).ok).toBe(true)
  })
})
