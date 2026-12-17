import { randomUUID } from 'node:crypto';
import { PayInput, type Rail, type RailPayment } from '../contract.ts';

/** In-memory sandbox rail. State is committed before the promise resolves. */
export class FakeRail implements Rail {
  private payments: (RailPayment & { run_id: string })[] = [];
  private keys = new Map<string, RailPayment>();

  async pay(request: PayInput & { run_id: string; idempotency_key?: string }): Promise<RailPayment> {
    const input = PayInput.parse({ payee: request.payee, amount_minor: request.amount_minor, ref: request.ref });
    const key = request.idempotency_key === undefined ? undefined : JSON.stringify([request.run_id, request.idempotency_key]);
    const previous = key === undefined ? undefined : this.keys.get(key);
    if (previous) return { ...previous };
    const payment: RailPayment = { ...input, id: randomUUID(), status: 'succeeded' };
    this.payments.push({ ...payment, run_id: request.run_id });
    if (key !== undefined) this.keys.set(key, payment);
    return { ...payment };
  }

  async list(run_id: string): Promise<RailPayment[]> {
    return this.payments.filter((p) => p.run_id === run_id).map(({ run_id: _, ...p }) => p);
  }
}
