import { describe, expect, it, beforeEach } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import type { ClientMessage, ServerMessage, PortfolioSnapshot } from '@/server/protocol';
import { createRuntime, qk, type Runtime } from '@/client/runtime';
import { TradeTicket } from './TradeTicket';
import { makeMarket } from '@/test/fixtures';

/**
 * Component tests run the real TradeTicket against a fake transport: we play the server by
 * pushing a book snapshot and answering RPCs, and assert on what the trader sees.
 */
function setupRuntime() {
  const sent: ClientMessage[] = [];
  let push: (m: ServerMessage) => void = () => {};
  const rt: Runtime = createRuntime({ send: (m) => sent.push(m), onMessage: (cb) => (push = cb), close: () => {} });
  const deliver = (m: ServerMessage) =>
    act(() => {
      push(m);
      rt.client.drain();
    });
  return { rt, sent, deliver };
}

const market = makeMarket('m1', 'Crypto');
const portfolio: PortfolioSnapshot = {
  account: { id: 'you', name: 'You', isBot: false, cashMicro: 100_000_000, lockedMicro: 0, promoMicro: 0, createdAt: 0, volumeMicro: 0 },
  positions: [],
  openOrders: [],
  orderHistory: [],
  activity: [],
  totals: { positionsValueMicro: 0, unrealizedPnlMicro: 0, realizedPnlMicro: 0, allTimePnlMicro: 0, totalValueMicro: 100_000_000 },
};

describe('TradeTicket', () => {
  let ctx: ReturnType<typeof setupRuntime>;
  beforeEach(() => {
    ctx = setupRuntime();
    ctx.rt.queryClient.setQueryData(qk.portfolio, portfolio);
  });

  const renderTicket = (props: Partial<Parameters<typeof TradeTicket>[0]> = {}) =>
    render(
      <QueryClientProvider client={ctx.rt.queryClient}>
        <TradeTicket market={market} {...props} />
      </QueryClientProvider>,
    );

  const pushBook = () => {
    ctx.deliver({ t: 'ready', serverTime: Date.now(), restored: false });
    ctx.deliver({
      t: 'snap',
      channel: 'book:m1',
      seq: 1,
      data: { marketId: 'm1', bids: [{ price: 48, shares: 100, orders: 1 }], asks: [{ price: 52, shares: 100, orders: 1 }] },
    });
  };

  it('shows live best prices for both outcomes and a fee-inclusive preview', async () => {
    renderTicket();
    pushBook();
    const outcomes = screen.getByRole('radiogroup', { name: 'Outcome' });
    expect(within(outcomes).getByRole('radio', { name: /Yes\s*52¢/ })).toBeInTheDocument();
    expect(within(outcomes).getByRole('radio', { name: /No\s*52¢/ })).toBeInTheDocument(); // NO = 100 − 48
    expect(screen.getByText('Total cost')).toBeInTheDocument();
    expect(screen.getByText('Payout if correct')).toBeInTheDocument();
  });

  it('blocks orders below the $4 minimum with a visible reason', async () => {
    const user = userEvent.setup();
    renderTicket();
    pushBook();
    const amount = screen.getByRole('textbox', { name: 'Amount' });
    await user.clear(amount);
    await user.type(amount, '3');
    expect(screen.getByText('Minimum order is $4.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Buy Yes/ })).toBeDisabled();
  });

  it('pre-fills a limit order from an order-book click', async () => {
    const { rerender } = renderTicket();
    pushBook();
    rerender(
      <QueryClientProvider client={ctx.rt.queryClient}>
        <TradeTicket market={market} limitPreset={{ price: 47, outcome: 'NO', side: 'SELL', nonce: 1 }} />
      </QueryClientProvider>,
    );
    expect(screen.getByRole('radio', { name: 'Limit' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('textbox', { name: /Price/ })).toHaveValue('47');
    expect(screen.getByRole('radio', { name: 'Sell' })).toHaveAttribute('aria-checked', 'true');
  });

  it('sends one idempotent placeOrder RPC after confirmation', async () => {
    const user = userEvent.setup();
    renderTicket();
    pushBook();
    await user.click(screen.getByRole('button', { name: /^Buy Yes · \$10\.00/ }));
    const dialog = screen.getByRole('dialog', { hidden: true });
    await user.click(within(dialog).getByRole('button', { name: 'Confirm buy', hidden: true }));
    const rpcs = ctx.sent.filter((m): m is Extract<ClientMessage, { t: 'rpc' }> => m.t === 'rpc' && m.method === 'placeOrder');
    expect(rpcs).toHaveLength(1);
    const params = rpcs[0]!.params as { clientOrderId: string; amountMicro: number; price: number; type: string };
    expect(params.clientOrderId).toMatch(/^web-/);
    expect(params).toMatchObject({ type: 'MARKET', amountMicro: 10_000_000, price: 55 }); // best ask 52 + 3¢ slippage guard
  });
});
