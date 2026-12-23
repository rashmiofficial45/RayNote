import { useEffect, useId, useState } from "react";
import { Layers2 } from "lucide-react";
import { getStoredGlassClarity, setStoredGlassClarity } from "../lib/theme";
import { sliderHaptic } from "../lib/haptics";

export function GlassClaritySlider({ label = "Liquid Glass", description }: {
  label?: string;
  description?: string;
} = {}) {
  const inputId = useId();
  const descriptionId = `${inputId}-description`;
  const [clarity, setClarity] = useState(() =>
    Number(document.documentElement.dataset.glassClarity ?? getStoredGlassClarity()),
  );

  useEffect(() => {
    const onClarityChange = (event: Event) => {
      setClarity((event as CustomEvent<number>).detail);
    };
    window.addEventListener("raynote:glass-clarity", onClarityChange);
    return () => window.removeEventListener("raynote:glass-clarity", onClarityChange);
  }, []);

  return (
    <div className="glass-clarity-control">
      <div className="glass-clarity-header">
        <label htmlFor={inputId}>{!description && <Layers2 size={14} aria-hidden="true" />}{label}</label>
        <span className="glass-clarity-value" aria-hidden="true">{clarity}%</span>
      </div>
      {description && <p id={descriptionId} className="settings-row-desc">{description}</p>}
      <div className="clarity-range">
        <input
          id={inputId}
          type="range"
          className="glass-clarity-slider"
          min={0}
          max={100}
          value={clarity}
          aria-describedby={description ? descriptionId : undefined}
          aria-valuetext={clarity === 0 ? "Solid" : clarity === 100 ? "Soft glass" : `${clarity}% clarity`}
          onChange={(event) => {
            const next = event.currentTarget.valueAsNumber;
            sliderHaptic(clarity, next, 0, 100);
            setStoredGlassClarity(next);
          }}
        />
        <span className="clarity-lens-path" aria-hidden="true">
          <span className="clarity-lens" style={{ left: `${clarity}%` }} />
        </span>
      </div>
      <div className="glass-clarity-scale" aria-hidden="true">
        <span>Solid</span><span>Soft glass</span>
      </div>
    </div>
  );
}
