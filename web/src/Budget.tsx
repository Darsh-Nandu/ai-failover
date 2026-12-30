import { useState } from 'react';

const EACH = 0.15; // what one request may cost at most
const REAL = 0.06; // what it turns out to cost
const LEFT = 1;

/** Shows why costs are reserved before the call: requests at the same moment cannot spend the same dollar. */
export function Budget() {
  const [wanted, setWanted] = useState(4);
  const [paid, setPaid] = useState(false);
  const fit = Math.min(wanted, Math.floor(LEFT / EACH + 1e-9));
  const refused = wanted - fit;
  return (
    <figure className="budget">
      <label htmlFor="together">
        Requests at the same moment <output>{wanted}</output>
      </label>
      <input id="together" type="range" min={1} max={12} value={wanted} onChange={(e) => (setWanted(Number(e.target.value)), setPaid(false))} />
      <div className="budget-bar" data-paid={paid || undefined} role="img" aria-label={`${fit} requests fit into the last dollar, ${refused} are refused`}>
        {Array.from({ length: fit }, (_, i) => <i key={i} style={{ width: `${(paid ? REAL : EACH) * 100}%` }} />)}
        <span>{paid ? `$${(LEFT - fit * REAL).toFixed(2)} left` : `$${(LEFT - fit * EACH).toFixed(2)} still free`}</span>
      </div>
      <div className="budget-refused" aria-hidden="true">
        {Array.from({ length: refused }, (_, i) => <i key={i} />)}
      </div>
      <figcaption>
        <p>
          {refused > 0
            ? `${fit} fit into the last dollar. The other ${refused === 1 ? 'one is' : `${refused} are`} refused before ${refused === 1 ? 'it costs' : 'they cost'} anything.`
            : `Each one sets aside the $${EACH.toFixed(2)} it could cost at most, so all ${wanted === 1 ? '' : `${wanted} `}fit.`}
        </p>
        <button type="button" className="button" onClick={() => setPaid(!paid)}>{paid ? 'Start again' : 'Let them finish'}</button>
      </figcaption>
    </figure>
  );
}
