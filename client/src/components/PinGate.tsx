import { useState } from 'react';

interface Props {
  onSuccess: () => void;
  onCancel: () => void;
  /** How many digits the exit PIN has (the PIN itself never leaves the server). */
  pinLength?: number;
}

// The PIN is checked by the server: it accepts the exit PIN from Admin -> Settings, or
// any manager/owner's own PIN. (It used to be compared right here against a copy the
// server had sent to the tablet -- and when no exit PIN was set, nothing could ever match.)
export default function PinGate({ onSuccess, onCancel, pinLength = 0 }: Props) {
  const [entry, setEntry] = useState('');
  const [error, setError] = useState(false);
  const [checking, setChecking] = useState(false);

  // Staff PINs are 4 digits; the exit PIN can be longer. Try at each of those lengths.
  const maxLength = Math.max(4, pinLength);
  const tryLengths = new Set([4, maxLength, ...(pinLength > 0 ? [pinLength] : [])]);

  const check = async (value: string) => {
    setChecking(true);
    let ok = false;
    try {
      const res = await fetch('/api/auth/verify-exit-pin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: value }),
      });
      ok = !!(await res.json()).ok;
    } catch {}
    setChecking(false);
    if (ok) { onSuccess(); return; }
    if (value.length >= maxLength) {
      setError(true);
      setTimeout(() => { setError(false); setEntry(''); }, 1000);
    }
  };

  const handleKey = (digit: string) => {
    if (digit === 'clear') {
      setEntry('');
      setError(false);
    } else if (digit === 'back') {
      setEntry(prev => prev.slice(0, -1));
    } else {
      if (checking || error || entry.length >= maxLength) return;
      const next = entry + digit;
      setEntry(next);
      if (tryLengths.has(next.length)) check(next);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center" onClick={onCancel}>
      <div className="bg-white rounded-2xl w-full max-w-xs p-6" onClick={e => e.stopPropagation()}>
        <h3 className="text-lg font-bold text-gray-900 text-center mb-1">Enter PIN</h3>
        <p className="text-xs text-gray-400 text-center mb-4">Admin access required</p>

        {/* PIN display */}
        <div className={`flex justify-center gap-2 mb-6 ${error ? 'animate-shake' : ''}`}>
          {Array.from({ length: maxLength }, (_, i) => (
            <div
              key={i}
              className={`w-4 h-4 rounded-full transition-colors ${
                error
                  ? 'bg-red-500'
                  : i < entry.length
                  ? 'bg-gray-900'
                  : 'bg-gray-200'
              }`}
            />
          ))}
        </div>

        {/* Keypad */}
        <div className="grid grid-cols-3 gap-2">
          {['1','2','3','4','5','6','7','8','9','clear','0','back'].map(key => (
            <button
              key={key}
              onClick={() => handleKey(key)}
              className={`h-14 rounded-xl text-lg font-semibold transition-all active:scale-95 ${
                key === 'clear'
                  ? 'bg-gray-100 text-gray-500 text-sm'
                  : key === 'back'
                  ? 'bg-gray-100 text-gray-500 text-sm'
                  : 'bg-gray-100 text-gray-900 hover:bg-gray-200'
              }`}
            >
              {key === 'back' ? '⌫' : key === 'clear' ? 'C' : key}
            </button>
          ))}
        </div>

        <button
          onClick={onCancel}
          className="w-full mt-4 py-2.5 text-sm text-gray-400 hover:text-gray-600"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}
