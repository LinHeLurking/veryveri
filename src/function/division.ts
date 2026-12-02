type DivisionOp = '//' | '%' | 'truncdiv' | 'truncmod';

// The caller handles division by zero as a separate exceptional exit.
// SMT-LIB div is Euclidean. Python rounds toward -∞; JS bigint rounds toward zero.
export function integerDivisionTerm(op: DivisionOp, numerator: string, divisor: string): string {
  const quotient = op === '//' || op === '%'
    ? '(ite (< d 0) (div (- n) (- d)) (div n d))'
    : '(let ((q (div (ite (< n 0) (- n) n) (ite (< d 0) (- d) d)))) (ite (= (< n 0) (< d 0)) q (- q)))';
  const result = op === '%' || op === 'truncmod' ? `(- n (* d ${quotient}))` : quotient;
  return `(let ((n ${numerator}) (d ${divisor})) ${result})`;
}
