/**
 * dropMONK – Quantization Control (Spec: drp.q)
 * ==============================================
 * Dropdown für Quantization-Level: instant, 1/4, 1/2, 1bar, 2bar, 4bar
 */

import React, { memo } from 'react';
import type { QuantizationLevel } from '../../context/DropContext';

interface QuantizationProps {
  value: QuantizationLevel;
  onChange: (level: QuantizationLevel) => void;
}

const QUANTIZATION_LABELS: Record<QuantizationLevel, string> = {
  instant: 'Sofort',
  '1/4': '1/4 Takt',
  '1/2': '1/2 Takt',
  '1bar': '1 Takt',
  '2bar': '2 Takte',
  '4bar': '4 Takte',
};

export const QuantizationControl = memo(function QuantizationControl({
  value,
  onChange,
}: QuantizationProps) {
  return (
    <div className="am-quantization flex items-center gap-2">
      <label className="text-[9px] text-neutral-400 uppercase tracking-wider">QUANT</label>
      <select
        value={value}
        aria-label="Quantisierung"
        onChange={(e) => onChange(e.target.value as QuantizationLevel)}
        className="am-sel"
      >
        {(['instant', '1/4', '1/2', '1bar', '2bar', '4bar'] as QuantizationLevel[]).map((level) => (
          <option key={level} value={level}>
            {QUANTIZATION_LABELS[level]}
          </option>
        ))}
      </select>
    </div>
  );
});