import { useState, useEffect } from 'react';
import { useTheme } from '../../hooks/useTheme';
import { withToken } from '../../lib/authFetch';

interface OrderItem {
  id?: number;
  item_name: string;
  variant_name?: string;
  quantity: number;
  item_price: number;
  notes?: string;
  customer_number?: number;
}

interface Props {
  tableNumber: string;
  orderId?: number;
  items: OrderItem[];
  subtotal: number;
  currency: string;
  onComplete: (method: 'cash' | 'card' | 'gift_card' | 'split', amountPaid: number, details?: PaymentDetails) => void;
  onBack: () => void;
  /** When true, enables receipt prompt flow after card payment */
  enableReceiptPrompt?: boolean;
}

/** What this screen worked out for the bill -- sent along so the server can store it. */
export interface PaymentDetails {
  subtotal: number;
  discount_name: string;
  discount_amount: number;
  tax_amount: number;
  tip_amount: number;
  card_surcharge: number;
  gift_amount: number;
  total: number;
}

interface TaxRate { id: number; name: string; rate: number; applies_to: string; is_active: number; }
interface Discount { id: number; name: string; type: string; value: number; code: string; }

export default function PaymentScreen({ tableNumber, orderId, items, subtotal, currency, onComplete, onBack, enableReceiptPrompt = false }: Props) {
  const theme = useTheme();
  const [view, setView] = useState<'summary' | 'cash' | 'card' | 'gift' | 'split'>('summary');
  const [taxRates, setTaxRates] = useState<TaxRate[]>([]);
  const [discounts, setDiscounts] = useState<Discount[]>([]);
  const [appliedDiscount, setAppliedDiscount] = useState<{ name: string; amount: number } | null>(null);
  const [discountCode, setDiscountCode] = useState('');
  const [tipPercent, setTipPercent] = useState(0);
  const [customTip, setCustomTip] = useState('');
  const [cashGiven, setCashGiven] = useState('');
  const [cashSubmitting, setCashSubmitting] = useState(false);
  const [giftCode, setGiftCode] = useState('');
  const [giftResult, setGiftResult] = useState<any>(null);
  const [giftCovered, setGiftCovered] = useState(0);
  const [cardProcessing, setCardProcessing] = useState(false);
  const [cardDone, setCardDone] = useState(false);
  const [splitWays, setSplitWays] = useState(2);
  const [splitPaid, setSplitPaid] = useState(0);
  const [splitPayingMethod, setSplitPayingMethod] = useState<'cash' | 'card' | null>(null);
  const [splitCashGiven, setSplitCashGiven] = useState('');
  const [splitProcessing, setSplitProcessing] = useState(false);
  const [splitError, setSplitError] = useState('');
  const [cardSurcharge, setCardSurcharge] = useState(3);
  const [tippingEnabled, setTippingEnabled] = useState(true);
  const [receiptPrompt, setReceiptPrompt] = useState(false);
  const [receiptPrinting, setReceiptPrinting] = useState(false);

  const printReceiptCopy = async (type: 'merchant' | 'customer' | 'both') => {
    try {
      const res = await fetch('/api/printer/receipt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          table_number: tableNumber,
          order_id: orderId || 0,
          type,
          payment_method: view === 'card' ? 'card' : view === 'gift' ? 'gift_card' : 'cash',
          amount_paid: total,
          tip_amount: tip,
          card_surcharge: view === 'card' ? surchargeAmount : 0,
        }),
      });
      const data = await res.json();
      if (data.html && type !== 'merchant') {
        // Open browser print dialog for customer copy
        const w = window.open('', '_blank', 'width=400,height=600');
        if (w) {
          w.document.write(data.html);
          w.document.close();
          w.focus();
          w.print();
          setTimeout(() => w.close(), 2000);
        }
      }
    } catch {
      // Silently fail — receipt printing is best-effort
    }
  };

  useEffect(() => {
    fetch('/api/tax-rates').then(r => r.json()).then(setTaxRates).catch(() => {});
    fetch('/api/discounts').then(r => r.json()).then(d => setDiscounts(d.filter((x: any) => x.is_active))).catch(() => {});
    fetch('/api/settings').then(r => r.json()).then(s => {
      if (s.card_surcharge) setCardSurcharge(parseFloat(s.card_surcharge) || 3);
      setTippingEnabled(s.tipping_enabled === '1');
    }).catch(() => {});
  }, []);

  // Calculations
  const taxRate = taxRates.find(t => t.is_active)?.rate || 7;
  const discountAmount = appliedDiscount?.amount || 0;
  const afterDiscount = Math.max(0, subtotal - discountAmount);
  const tax = afterDiscount * (taxRate / 100);
  const tip = customTip ? parseFloat(customTip) || 0 : afterDiscount * (tipPercent / 100);
  const cashTotal = afterDiscount + tax + tip;
  const surchargeAmount = afterDiscount * (cardSurcharge / 100);
  const cardTotal = afterDiscount + surchargeAmount + tax + tip;
  // A gift card can cover part of the bill without covering all of it -- whatever it
  // doesn't cover is what's actually still due, and everything downstream (the Cash/
  // Card views, the button amounts, what gets charged) needs to key off that, not the
  // pre-credit total.
  const total = Math.max(0, (view === 'card' ? cardTotal : cashTotal) - giftCovered);
  const changeDue = parseFloat(cashGiven) - total;
  // Split doesn't interact with a gift card credit -- keeping those two combined is an
  // edge case explosion (which guest's portion does the credit reduce?) that isn't worth
  // solving here. Split divides the plain cash total, cent-accurate so it always sums
  // back to the total exactly (the last guests absorb the leftover pennies, not lost).
  const splitCents = Math.round(cashTotal * 100);
  const splitBase = Math.floor(splitCents / splitWays);
  const splitRemainder = splitCents - splitBase * splitWays;
  const splitAmounts = Array.from({ length: splitWays }, (_, i) => (splitBase + (i < splitRemainder ? 1 : 0)) / 100);

  const r2 = (n: number) => Math.round(n * 100) / 100;
  const detailsFor = (method: 'cash' | 'card' | 'gift_card' | 'split'): PaymentDetails => ({
    subtotal: r2(subtotal),
    discount_name: appliedDiscount?.name || '',
    discount_amount: r2(discountAmount),
    tax_amount: r2(tax),
    tip_amount: r2(tip),
    card_surcharge: method === 'card' ? r2(surchargeAmount) : 0,
    gift_amount: method === 'gift_card' ? r2(cashTotal) : r2(giftCovered),
    total: r2(method === 'card' ? cardTotal : cashTotal),
  });

  const applyDiscount = async (discountId?: number) => {
    const body: any = {};
    if (discountId) body.discount_id = discountId;
    else if (discountCode.trim()) body.code = discountCode.trim();
    else return;
    if (orderId) body.order_id = orderId;

    // Calculate locally since we might not have an order_id
    const d = discounts.find(x => discountId ? x.id === discountId : x.code === discountCode.trim());
    if (!d) return;
    let amt = 0;
    if (d.type === 'percent') amt = subtotal * (d.value / 100);
    else if (d.type === 'fixed') amt = d.value;
    else if (d.type === 'bogo') amt = Math.min(...items.map(i => i.item_price));
    setAppliedDiscount({ name: d.name, amount: amt });
    setDiscountCode('');
  };

  const handleCashPay = async () => {
    if (changeDue < 0 || !cashGiven || cashSubmitting) return;
    setCashSubmitting(true);
    try {
      await fetch('/api/cash-drawer/transaction', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ amount: total, type: 'in' }) }).catch(() => {});
      onComplete('cash', parseFloat(cashGiven), detailsFor('cash'));
    } finally {
      setCashSubmitting(false);
    }
  };

  const [cardError, setCardError] = useState('');

  // Shared by the main Card flow and each Split Check guest's card portion: opens
  // whichever provider is actually configured (priority: Helcim -> Square -> Stripe,
  // same as the server's unified endpoint), waits for its popup to report success or
  // close, and reports the result back through the caller's own state setters.
  const openCardPopup = async (
    amount: number,
    onSuccess: () => void,
    setError: (s: string) => void,
    setProcessing: (b: boolean) => void
  ) => {
    setProcessing(true);
    setError('');
    try {
      const providerRes = await fetch('/api/payments/provider');
      const providerData = await providerRes.json();
      const active = providerData.active;
      if (active === 'none') {
        setProcessing(false);
        setError('No payment provider configured — add one in Admin -> Settings, or use Cash.');
        return;
      }

      const payUrl = withToken(`/api/payments/${active}/pay?amount=${amount.toFixed(2)}&table=${encodeURIComponent(tableNumber)}`);
      const popup = window.open(payUrl, active + 'Pay' + Date.now(), 'width=440,height=520,scrollbars=yes,resizable=yes');
      if (!popup) { setProcessing(false); setError('Popup blocked — allow popups for this site.'); return; }

      const successMarker = active + '-pay-success';   // stripe-pay-success | square-pay-success | helcim-pay-success
      let paymentCompleted = false;
      let pollTimer: ReturnType<typeof setInterval>;
      const handleMessage = (event: MessageEvent) => {
        if (typeof event.data === 'string' && event.data.includes(successMarker)) {
          paymentCompleted = true;
          window.removeEventListener('message', handleMessage);
          clearInterval(pollTimer);
          setProcessing(false);
          onSuccess();
        }
      };
      window.addEventListener('message', handleMessage);

      pollTimer = setInterval(() => {
        if (popup.closed) {
          clearInterval(pollTimer);
          window.removeEventListener('message', handleMessage);
          setProcessing(false);
          if (!paymentCompleted) setError("Payment window was closed. If the customer didn't pay, try Cash instead.");
        }
      }, 500);
    } catch {
      setProcessing(false);
      setError('Payment failed — check internet connection.');
    }
  };

  const handleCardPay = () => openCardPopup(total, () => {
    setCardDone(true);
    if (enableReceiptPrompt) setReceiptPrompt(true);
    else onComplete('card', total, detailsFor('card'));
  }, setCardError, setCardProcessing);

  const handleGiftRedeem = async () => {
    if (!giftCode.trim()) return;
    const res = await fetch(`/api/gift-cards/${encodeURIComponent(giftCode.trim())}`);
    const card = await res.json();
    if (card.error) { setGiftResult({ error: card.error }); return; }
    const due = total;
    if (card.balance >= due) {
      await fetch('/api/gift-cards/redeem', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: giftCode.trim(), amount: due }) });
      setGiftResult({ success: true, remaining: card.balance - due });
      setTimeout(() => onComplete('gift_card', due, detailsFor('gift_card')), 1500);
    } else if (card.balance > 0) {
      // Redeem whatever's actually on the card now and let staff finish the rest with
      // Cash/Card -- this used to just stop here and redeem nothing at all.
      await fetch('/api/gift-cards/redeem', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: giftCode.trim(), amount: card.balance }) });
      setGiftCovered(prev => prev + card.balance);
      setGiftResult({ partial: true, balance: card.balance, remaining: due - card.balance });
    } else {
      setGiftResult({ error: 'This gift card has no balance.' });
    }
  };

  // Each guest's portion has to actually be collected -- Cash or Card -- before it
  // counts as paid. This used to just increment a counter with no money involved.
  const handleSplitCashConfirm = async () => {
    const amt = splitAmounts[splitPaid];
    const given = parseFloat(splitCashGiven);
    if (!given || given < amt || splitProcessing) return;
    setSplitProcessing(true);
    try {
      await fetch('/api/cash-drawer/transaction', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ amount: amt, type: 'in' }) }).catch(() => {});
      const next = splitPaid + 1;
      setSplitPaid(next);
      setSplitPayingMethod(null);
      setSplitCashGiven('');
      if (next >= splitWays) setTimeout(() => onComplete('split', cashTotal, detailsFor('split')), 300);
    } finally {
      setSplitProcessing(false);
    }
  };

  const handleSplitCardPay = () => {
    const amt = splitAmounts[splitPaid] * (1 + cardSurcharge / 100);
    openCardPopup(amt, () => {
      const next = splitPaid + 1;
      setSplitPaid(next);
      setSplitPayingMethod(null);
      if (next >= splitWays) setTimeout(() => onComplete('split', cashTotal, detailsFor('split')), 300);
    }, setSplitError, setSplitProcessing);
  };

  const quickCash = [1, 5, 10, 20, 50, 100];
  const tipOptions = [0, 15, 18, 20, 25];

  return (
    <div className="h-full flex flex-col md:flex-row overflow-auto">
      {/* Left — Order + Totals. Fixed-width sidebar only makes sense once there's room for a
          second column beside it (desktop/tablet-landscape) — below that it has to be full-width
          and stack above the payment buttons, or the buttons get squeezed into an unusable sliver. */}
      <div className="w-full md:w-[400px] flex flex-col shrink-0 max-h-[45vh] md:max-h-none" style={{ background: theme.bgCard, color: theme.text, borderRight: `1px solid ${theme.border}` }}>
        <div className="px-5 py-3 flex items-center justify-between" style={{ borderBottom: `1px solid ${theme.border}` }}>
          <button onClick={onBack} className="hover:opacity-80 text-sm" style={{ color: theme.textMuted }}>← Back</button>
          <span className="text-sm font-medium" style={{ color: theme.textMuted }}>Table {tableNumber}</span>
        </div>

        <div className="flex-1 overflow-auto p-3 space-y-1">
          {items.map((item, idx) => (
            <div key={idx} className="flex items-center justify-between py-1.5 px-3 rounded-lg text-sm" style={{ background: `${theme.bgCardHover}50` }}>
              <span className="flex-1" style={{ color: theme.text }}>
                {item.quantity > 1 && <span className="font-bold mr-1" style={{ color: theme.primary }}>{item.quantity}×</span>}
                {item.item_name}
              </span>
              <span className="ml-2" style={{ color: theme.textSecondary }}>{currency}{(item.item_price * item.quantity).toFixed(2)}</span>
            </div>
          ))}
        </div>

        {/* Totals breakdown */}
        <div className="p-4 space-y-1.5 text-sm" style={{ borderTop: `1px solid ${theme.border}` }}>
          <div className="flex justify-between" style={{ color: theme.textSecondary }}>
            <span>Subtotal</span><span>{currency}{subtotal.toFixed(2)}</span>
          </div>
          {appliedDiscount && (
            <div className="flex justify-between" style={{ color: theme.success }}>
              <span>{appliedDiscount.name}</span><span>-{currency}{discountAmount.toFixed(2)}</span>
            </div>
          )}
          {giftCovered > 0 && (
            <div className="flex justify-between" style={{ color: theme.success }}>
              <span>Gift Card Applied</span><span>-{currency}{giftCovered.toFixed(2)}</span>
            </div>
          )}
          <div className="flex justify-between" style={{ color: theme.textSecondary }}>
            <span>Tax ({taxRate}%)</span><span>{currency}{tax.toFixed(2)}</span>
          </div>
          {view === 'card' && cardSurcharge > 0 && (
            <div className="flex justify-between" style={{ color: theme.accent }}>
              <span>Card processing ({cardSurcharge}%)</span><span>+{currency}{surchargeAmount.toFixed(2)}</span>
            </div>
          )}
          {tip > 0 && (
            <div className="flex justify-between" style={{ color: theme.info }}>
              <span>Tip</span><span>{currency}{tip.toFixed(2)}</span>
            </div>
          )}
          <div className="flex justify-between text-xl font-black pt-2" style={{ color: theme.text, borderTop: `1px solid ${theme.border}` }}>
            <span>TOTAL</span><span style={{ color: theme.success }}>{currency}{total.toFixed(2)}</span>
          </div>
        </div>
      </div>

      {/* Right — Payment interaction */}
      <div className="flex-1 flex flex-col overflow-auto" style={{ background: theme.bg }}>
        {view === 'summary' && (
          <div className="flex-1 flex flex-col items-center justify-center p-6 max-w-md mx-auto w-full">
            {/* Discount */}
            <div className="w-full mb-4">
              <div className="flex gap-2 mb-2">
                <input value={discountCode} onChange={e => setDiscountCode(e.target.value.toUpperCase())} placeholder="Discount code"
                  className="flex-1 rounded-lg px-3 py-2 text-sm outline-none" style={{ background: theme.bgInput, color: theme.text, border: `1px solid ${theme.border}` }} />
                <button onClick={() => applyDiscount()} className="px-4 py-2 rounded-lg text-xs font-medium" style={{ background: theme.bgCardHover, color: theme.textSecondary }}>Apply</button>
              </div>
              {discounts.length > 0 && !appliedDiscount && (
                <div className="flex flex-wrap gap-1">
                  {discounts.map(d => (
                    <button key={d.id} onClick={() => applyDiscount(d.id)} className="px-2 py-1 rounded text-[10px]" style={{ background: theme.bgInput, color: theme.textSecondary }}>
                      {d.name} ({d.type === 'percent' ? `${d.value}%` : `$${d.value}`})
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Tip */}
            {tippingEnabled && (
              <div className="w-full mb-6">
                <span className="text-xs mb-2 block" style={{ color: theme.textMuted }}>Tip</span>
                <div className="flex gap-2">
                  {tipOptions.map(p => (
                    <button key={p} onClick={() => { setTipPercent(p); setCustomTip(''); }}
                      className="flex-1 py-2 rounded-lg text-sm font-medium transition-colors"
                      style={tipPercent === p && !customTip ? { background: theme.info, color: '#fff' } : { background: theme.bgInput, color: theme.textSecondary }}>
                      {p === 0 ? 'None' : `${p}%`}
                    </button>
                  ))}
                  <input value={customTip} onChange={e => { setCustomTip(e.target.value); setTipPercent(0); }} placeholder="$"
                    type="number" className="w-16 rounded-lg px-2 py-2 text-sm text-center outline-none" style={{ background: theme.bgInput, color: theme.text, border: `1px solid ${theme.border}` }} />
                </div>
              </div>
            )}

            {/* Payment method buttons */}
            <div className="w-full space-y-3">
              <button onClick={() => setView('cash')} className="w-full rounded-2xl p-5 flex items-center gap-4 transition-all active:scale-[0.98]" style={{ background: `linear-gradient(to bottom, ${theme.success}, ${theme.successDark})`, boxShadow: `0 4px 12px ${theme.success}30` }}>
                <span className="text-4xl">💵</span>
                <div className="text-left"><div className="text-xl font-bold text-white">Cash</div><div className="text-xs" style={{ color: '#ffffffbb' }}>No processing fee</div></div>
                <span className="ml-auto text-xl font-black text-white">{currency}{cashTotal.toFixed(2)}</span>
              </button>
              <button onClick={() => setView('card')} className="w-full rounded-2xl p-5 flex items-center gap-4 transition-all active:scale-[0.98]" style={{ background: `linear-gradient(to bottom, ${theme.info}, ${theme.infoDark})`, boxShadow: `0 4px 12px ${theme.info}30` }}>
                <span className="text-4xl">💳</span>
                <div className="text-left">
                  <div className="text-xl font-bold text-white">Card</div>
                  <div className="text-xs" style={{ color: '#ffffffbb' }}>Includes {cardSurcharge}% processing fee</div>
                </div>
                <span className="ml-auto text-xl font-black text-white">{currency}{cardTotal.toFixed(2)}</span>
              </button>
              <div className="flex gap-3">
                <button onClick={() => setView('gift')} className="flex-1 rounded-xl p-4 flex items-center gap-3 transition-all active:scale-[0.98]" style={{ background: `linear-gradient(to bottom, ${theme.purple}, ${theme.purple}cc)` }}>
                  <span className="text-2xl">🎁</span>
                  <span className="font-bold text-white">Gift Card</span>
                </button>
                <button onClick={() => setView('split')} className="flex-1 rounded-xl p-4 flex items-center gap-3 transition-all active:scale-[0.98]" style={{ background: `linear-gradient(to bottom, ${theme.accent}, ${theme.accentDark})` }}>
                  <span className="text-2xl">✂️</span>
                  <span className="font-bold text-white">Split Check</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Cash */}
        {view === 'cash' && (
          <div className="flex-1 flex flex-col items-center justify-center p-6 max-w-md mx-auto w-full">
            <div className="text-center mb-4">
              <div className="text-sm" style={{ color: theme.textMuted }}>Amount Due</div>
              <div className="text-4xl font-black" style={{ color: theme.success }}>{currency}{total.toFixed(2)}</div>
            </div>
            <div className="w-full rounded-2xl p-4 mb-4" style={{ background: theme.bgCard }}>
              <div className="text-3xl font-black text-center mb-4" style={{ color: theme.text }}>
                {cashGiven ? `${currency}${parseFloat(cashGiven).toFixed(2)}` : `${currency}0.00`}
              </div>
              <div className="grid grid-cols-3 gap-2 mb-3">
                {quickCash.map(a => (
                  <button key={a} onClick={() => setCashGiven(String(a))}
                    className="py-3 rounded-xl font-bold text-lg"
                    style={parseFloat(cashGiven) === a ? { background: theme.success, color: '#fff' } : { background: theme.bgCardHover, color: theme.textSecondary }}>
                    ${a}
                  </button>
                ))}
              </div>
              <button onClick={() => setCashGiven(total.toFixed(2))} className="w-full py-2 rounded-xl text-sm mb-2" style={{ background: theme.bgCardHover, color: theme.textSecondary }}>Exact ({currency}{total.toFixed(2)})</button>
              <input type="tel" inputMode="decimal" value={cashGiven} onChange={e => setCashGiven(e.target.value.replace(/[^0-9.]/g, ''))}
                placeholder="Custom" className="w-full rounded-xl px-4 py-3 text-center text-xl font-bold outline-none" style={{ background: theme.bg, color: theme.text, border: `1px solid ${theme.border}` }} />
            </div>
            {parseFloat(cashGiven) > 0 && (
              <div className="w-full rounded-2xl p-4 text-center mb-4" style={{ background: changeDue >= 0 ? `${theme.success}20` : `${theme.danger}20`, border: `1px solid ${changeDue >= 0 ? `${theme.success}40` : `${theme.danger}40`}` }}>
                <div className="text-sm" style={{ color: theme.textSecondary }}>{changeDue >= 0 ? 'Change Due' : 'Short'}</div>
                <div className="text-4xl font-black" style={{ color: changeDue >= 0 ? theme.success : theme.danger }}>{currency}{Math.abs(changeDue).toFixed(2)}</div>
              </div>
            )}
            <div className="flex gap-3 w-full">
              <button onClick={() => { setView('summary'); setCashGiven(''); }} className="flex-1 py-4 rounded-xl font-semibold" style={{ background: theme.bgCardHover, color: theme.textSecondary }}>Back</button>
              <button onClick={handleCashPay} disabled={changeDue < 0 || !cashGiven || cashSubmitting}
                className="flex-1 py-4 rounded-xl font-bold text-lg disabled:opacity-30" style={{ background: theme.success, color: '#fff', boxShadow: `0 4px 12px ${theme.success}30` }}>{cashSubmitting ? 'Processing...' : 'Complete'}</button>
            </div>
          </div>
        )}

        {/* Card */}
        {view === 'card' && (
          <div className="flex-1 flex items-center justify-center p-6">
            <div className="text-center w-full max-w-sm">
              {!cardDone ? (
                <>
                  <div className="w-20 h-20 mx-auto mb-5 rounded-full flex items-center justify-center" style={{ background: `${theme.info}20` }}><span className="text-4xl">💳</span></div>
                  <h2 className="text-2xl font-bold mb-2" style={{ color: theme.text }}>
                    {cardProcessing ? 'Processing...' : 'Card Payment'}
                  </h2>
                  <p className="text-sm mb-4" style={{ color: theme.textMuted }}>
                    {cardProcessing ? 'Complete payment in the secure checkout window' : ''}
                  </p>
                  {cardError && (
                    <div className="mb-4 px-4 py-3 rounded-xl text-sm font-medium" style={{ background: '#ef444420', color: '#ef4444' }}>
                      {cardError}
                    </div>
                  )}
                  {cardProcessing ? (
                    <div className="mt-4">
                      <div className="animate-spin w-8 h-8 border-4 rounded-full mx-auto mb-3" style={{ borderColor: `${theme.info}30`, borderTopColor: theme.info }} />
                    </div>
                  ) : (
                    <div className="flex flex-col gap-3">
                      <button onClick={handleCardPay}
                        className="w-full py-4 rounded-2xl font-bold text-lg text-white transition-all active:scale-[0.98]"
                        style={{ background: theme.info, boxShadow: `0 4px 12px ${theme.info}30` }}>
                        {cardError ? 'Try Again' : 'Pay'} {currency}{total.toFixed(2)}
                      </button>
                      <button onClick={() => { setCardError(''); setView('summary'); }}
                        className="w-full py-3 rounded-xl font-semibold"
                        style={{ background: theme.bgCardHover, color: theme.textSecondary }}>
                        Cancel
                      </button>
                    </div>
                  )}
                </>
              ) : receiptPrompt ? (
                <>
                  <div className="w-24 h-24 mx-auto mb-6 rounded-full flex items-center justify-center" style={{ background: `${theme.success}20` }}>
                    <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke={theme.success} strokeWidth="2.5" strokeLinecap="round"><path d="M20 6L9 17l-5-5"/></svg>
                  </div>
                  <h2 className="text-2xl font-bold mb-2" style={{ color: theme.text }}>Payment Complete!</h2>
                  <p className="text-lg font-bold mb-6" style={{ color: theme.success }}>{currency}{total.toFixed(2)}</p>
                  <div className="flex flex-col gap-3 w-72 mx-auto">
                    <button
                      onClick={async () => {
                        setReceiptPrinting(true);
                        await printReceiptCopy('customer');
                        setReceiptPrinting(false);
                        onComplete('card', total, detailsFor('card'));
                      }}
                      disabled={receiptPrinting}
                      className="w-full py-4 rounded-2xl font-bold text-lg transition-all active:scale-[0.98] disabled:opacity-60"
                      style={{ background: theme.info, color: '#fff', boxShadow: `0 4px 12px ${theme.info}30` }}
                    >
                      {receiptPrinting ? 'Printing...' : '\uD83D\uDDA8 Print Receipt'}
                    </button>
                    <button
                      onClick={() => onComplete('card', total, detailsFor('card'))}
                      className="w-full py-4 rounded-2xl font-semibold text-base transition-all active:scale-[0.98]"
                      style={{ background: theme.bgCardHover, color: theme.textSecondary }}
                    >
                      No Receipt
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <div className="w-24 h-24 mx-auto mb-6 rounded-full flex items-center justify-center" style={{ background: `${theme.success}20` }}>
                    <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke={theme.success} strokeWidth="2.5" strokeLinecap="round"><path d="M20 6L9 17l-5-5"/></svg>
                  </div>
                  <h2 className="text-2xl font-bold mb-2" style={{ color: theme.text }}>Approved!</h2>
                  <p className="text-lg font-bold" style={{ color: theme.success }}>{currency}{total.toFixed(2)}</p>
                </>
              )}
            </div>
          </div>
        )}

        {/* Gift Card */}
        {view === 'gift' && (
          <div className="flex-1 flex flex-col items-center justify-center p-6 max-w-md mx-auto w-full">
            <span className="text-5xl mb-4">🎁</span>
            <h2 className="text-xl font-bold mb-4" style={{ color: theme.text }}>Gift Card Payment</h2>
            <div className="w-full flex gap-2 mb-4">
              <input value={giftCode} onChange={e => setGiftCode(e.target.value.toUpperCase())} placeholder="Enter gift card code"
                className="flex-1 rounded-xl px-4 py-3 font-mono text-lg text-center outline-none" style={{ background: theme.bgInput, color: theme.text, border: `1px solid ${theme.border}` }} />
              <button onClick={handleGiftRedeem} className="px-6 py-3 rounded-xl font-bold" style={{ background: theme.purple, color: '#fff' }}>Redeem</button>
            </div>
            {giftResult?.error && <p className="text-sm" style={{ color: theme.danger }}>{giftResult.error}</p>}
            {giftResult?.success && (
              <div className="w-full rounded-xl p-4 text-center" style={{ background: `${theme.success}20`, border: `1px solid ${theme.success}40` }}>
                <div className="text-lg font-bold" style={{ color: theme.success }}>Payment Complete!</div>
                <div className="text-sm" style={{ color: theme.textSecondary }}>Remaining balance: {currency}{giftResult.remaining.toFixed(2)}</div>
              </div>
            )}
            {giftResult?.partial && (
              <div className="w-full rounded-xl p-4 text-center" style={{ background: `${theme.accent}20`, border: `1px solid ${theme.accent}40` }}>
                <div className="font-bold" style={{ color: theme.accent }}>Applied {currency}{giftResult.balance.toFixed(2)} from the gift card</div>
                <div className="text-sm mb-3" style={{ color: theme.textSecondary }}>Remaining to pay: {currency}{giftResult.remaining.toFixed(2)}</div>
                <div className="flex gap-2">
                  <button onClick={() => { setGiftResult(null); setGiftCode(''); setView('cash'); }} className="flex-1 py-2.5 rounded-lg font-bold text-sm" style={{ background: theme.success, color: '#fff' }}>Pay Remaining — Cash</button>
                  <button onClick={() => { setGiftResult(null); setGiftCode(''); setView('card'); }} className="flex-1 py-2.5 rounded-lg font-bold text-sm" style={{ background: theme.info, color: '#fff' }}>Pay Remaining — Card</button>
                </div>
              </div>
            )}
            {!giftResult?.partial && (
              <button onClick={() => setView('summary')} className="mt-4 text-sm" style={{ color: theme.textMuted }}>Back</button>
            )}
          </div>
        )}

        {/* Split Check */}
        {view === 'split' && (
          <div className="flex-1 flex flex-col items-center justify-center p-6 max-w-md mx-auto w-full">
            <span className="text-5xl mb-4">✂️</span>
            <h2 className="text-xl font-bold mb-2" style={{ color: theme.text }}>Split Check</h2>
            <p className="text-sm mb-6" style={{ color: theme.textMuted }}>Total: {currency}{cashTotal.toFixed(2)}</p>

            {!splitPayingMethod && (
              <div className="flex items-center gap-4 mb-6">
                <button onClick={() => setSplitWays(Math.max(2, splitWays - 1))} disabled={splitPaid > 0} className="w-12 h-12 rounded-xl text-xl font-bold disabled:opacity-30" style={{ background: theme.bgCardHover, color: theme.text }}>-</button>
                <div className="text-center">
                  <div className="text-4xl font-black" style={{ color: theme.text }}>{splitWays}</div>
                  <div className="text-xs" style={{ color: theme.textMuted }}>ways</div>
                </div>
                <button onClick={() => setSplitWays(splitWays + 1)} disabled={splitPaid > 0} className="w-12 h-12 rounded-xl text-xl font-bold disabled:opacity-30" style={{ background: theme.bgCardHover, color: theme.text }}>+</button>
              </div>
            )}

            {!splitPayingMethod && (
              <div className="w-full space-y-2 mb-4">
                {splitAmounts.map((amt, i) => (
                  <div key={i} className="flex items-center gap-3 px-4 py-3 rounded-xl" style={i < splitPaid ? { background: `${theme.success}20`, border: `1px solid ${theme.success}40` } : { background: theme.bgCard, border: `1px solid ${theme.border}` }}>
                    <span className="text-sm font-medium" style={{ color: theme.text }}>Guest {i + 1}</span>
                    <span className="ml-auto text-sm font-bold" style={{ color: theme.text }}>{currency}{amt.toFixed(2)}</span>
                    {i < splitPaid ? (
                      <span className="text-xs font-bold" style={{ color: theme.success }}>PAID</span>
                    ) : i === splitPaid ? (
                      <div className="flex gap-1.5">
                        <button onClick={() => setSplitPayingMethod('cash')} className="px-2.5 py-1.5 rounded-lg text-xs font-bold" style={{ background: theme.success, color: '#fff' }}>💵 Cash</button>
                        <button onClick={() => { setSplitPayingMethod('card'); handleSplitCardPay(); }} className="px-2.5 py-1.5 rounded-lg text-xs font-bold" style={{ background: theme.info, color: '#fff' }}>💳 Card</button>
                      </div>
                    ) : (
                      <span className="text-xs" style={{ color: theme.textMuted }}>Waiting</span>
                    )}
                  </div>
                ))}
              </div>
            )}

            {splitPayingMethod === 'cash' && (
              <div className="w-full rounded-xl p-4 mb-4" style={{ background: theme.bgCard, border: `1px solid ${theme.border}` }}>
                <div className="text-center mb-3">
                  <div className="text-sm" style={{ color: theme.textMuted }}>Guest {splitPaid + 1} owes</div>
                  <div className="text-3xl font-black" style={{ color: theme.success }}>{currency}{splitAmounts[splitPaid].toFixed(2)}</div>
                </div>
                <input type="tel" inputMode="decimal" value={splitCashGiven} onChange={e => setSplitCashGiven(e.target.value.replace(/[^0-9.]/g, ''))}
                  placeholder="Cash given" autoFocus className="w-full rounded-xl px-4 py-3 text-center text-xl font-bold outline-none mb-3" style={{ background: theme.bg, color: theme.text, border: `1px solid ${theme.border}` }} />
                <div className="flex gap-2">
                  <button onClick={() => { setSplitPayingMethod(null); setSplitCashGiven(''); }} className="flex-1 py-3 rounded-xl font-semibold text-sm" style={{ background: theme.bgCardHover, color: theme.textSecondary }}>Back</button>
                  <button onClick={handleSplitCashConfirm} disabled={!splitCashGiven || parseFloat(splitCashGiven) < splitAmounts[splitPaid] || splitProcessing}
                    className="flex-1 py-3 rounded-xl font-bold text-sm disabled:opacity-30" style={{ background: theme.success, color: '#fff' }}>
                    {splitProcessing ? 'Processing...' : 'Confirm'}
                  </button>
                </div>
              </div>
            )}

            {splitPayingMethod === 'card' && (
              <div className="w-full rounded-xl p-4 mb-4 text-center" style={{ background: theme.bgCard, border: `1px solid ${theme.border}` }}>
                <div className="text-sm mb-2" style={{ color: theme.textMuted }}>Guest {splitPaid + 1} — {currency}{(splitAmounts[splitPaid] * (1 + cardSurcharge / 100)).toFixed(2)}</div>
                {splitError ? (
                  <>
                    <div className="mb-3 px-3 py-2 rounded-lg text-sm font-medium" style={{ background: '#ef444420', color: '#ef4444' }}>{splitError}</div>
                    <div className="flex gap-2">
                      <button onClick={() => { setSplitPayingMethod(null); setSplitError(''); }} className="flex-1 py-2.5 rounded-xl font-semibold text-sm" style={{ background: theme.bgCardHover, color: theme.textSecondary }}>Back</button>
                      <button onClick={handleSplitCardPay} className="flex-1 py-2.5 rounded-xl font-bold text-sm" style={{ background: theme.info, color: '#fff' }}>Try Again</button>
                    </div>
                  </>
                ) : (
                  <div className="animate-spin w-8 h-8 border-4 rounded-full mx-auto" style={{ borderColor: `${theme.info}30`, borderTopColor: theme.info }} />
                )}
              </div>
            )}

            {!splitPayingMethod && (
              <button onClick={() => { setView('summary'); setSplitPaid(0); setSplitError(''); }} className="text-sm" style={{ color: theme.textMuted }}>Cancel Split</button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
