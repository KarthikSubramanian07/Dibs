import { x } from "y";

export const A = 1;
let b = 2, c = 3;
const arrow = (a: number) => a + 1;
export function f(a: number): number { return a; }
export default function g() {}
// class doc
export class Foo extends Bar {
  private x = 1;
  constructor() { super(); }
  method(a: string): void {}
  static s() {}
  get v() { return 1; }
}
abstract class Abs { abstract m(): void; }
interface I { a: number }
export type T = { a: number };
enum E { A, B }
namespace NS { export function inner() {} }
declare function d(): void;
