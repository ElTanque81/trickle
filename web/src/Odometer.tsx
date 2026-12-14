/**
 * The meter: a rolling-digit counter, like a water meter, showing the amount
 * spent to the last of 7 decimals. Each digit is a vertical strip of 0-9
 * that slides to its value.
 */
type Props = { value: string; unit: string; label: string }

export function Odometer({ value, unit, label }: Props) {
  const [whole, frac = ''] = value.split('.')
  return (
    <div className="odometer" role="img" aria-label={`${label}: ${value} ${unit}`}>
      <div className="odo-digits" aria-hidden="true">
        {[...whole].map((d, i) => (
          <Digit key={`w${i}`} d={d} />
        ))}
        <span className="odo-point">.</span>
        {[...frac].map((d, i) => (
          <Digit key={`f${i}`} d={d} small={i >= 4} />
        ))}
      </div>
      <span className="odo-unit">{unit}</span>
    </div>
  )
}

function Digit({ d, small }: { d: string; small?: boolean }) {
  const n = Number(d)
  return (
    <span className={`odo-cell${small ? ' odo-small' : ''}`}>
      <span className="odo-strip" style={{ transform: `translateY(${-n * 10}%)` }}>
        {'0123456789'.split('').map((x) => (
          <span key={x}>{x}</span>
        ))}
      </span>
    </span>
  )
}
