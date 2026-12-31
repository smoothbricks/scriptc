import { expect, test } from "vitest";
import {
  analyzeInt32Slots,
  classCaseSwitchClasses,
  dynamicallyExposedClasses,
  dynamicFieldStores,
  dynamicStoreWrites,
  Int32Slots,
  isReachableDispatchHelper,
  matchUnexposedCallbackSeq,
} from "./int32-slots.js";
import {
  BOOL,
  DYN,
  F64,
  STRING,
  VOID,
  type IrClassDef,
  type IrExpr,
  type IrFunction,
  type IrModule,
  type IrStmt,
  type IrType,
} from "./ir.js";

const loc = { file: "test.ts", start: 0, end: 0 };
const obj = (className: string): IrType => ({ kind: "object", className });
const num = (value: number): IrExpr => ({ loc, kind: "numLit", value, type: F64 });
const ref = (localId: string, type: IrType = F64): IrExpr => ({
  loc,
  kind: "varRef",
  localId,
  type,
});
const bin = (op: "|" | "&" | "+" | "-" | "/" | "*" | "%", left: IrExpr, right: IrExpr): IrExpr => ({
  loc,
  kind: "bin",
  op,
  left,
  right,
  type: F64,
});
const cmp = (op: "===" | "!==" | ">", left: IrExpr, right: IrExpr): IrExpr => ({
  loc,
  kind: "bin",
  op,
  left,
  right,
  type: BOOL,
});
const cond = (test: IrExpr, then: IrExpr, else_: IrExpr): IrExpr => ({
  loc,
  kind: "ternary",
  cond: test,
  then,
  else_,
  type: then.type,
});
const get = (target: IrExpr, className: string, field: string): IrExpr => ({
  loc,
  kind: "fieldGet",
  obj: target,
  className,
  field,
  type: F64,
});
const set = (target: IrExpr, className: string, field: string, value: IrExpr): IrStmt => ({
  loc,
  kind: "fieldSet",
  obj: target,
  className,
  field,
  value,
});
const call = (callee: string, args: IrExpr[], type: IrType = F64): IrExpr => ({
  loc,
  kind: "call",
  callee,
  args,
  type,
});
const stmt = (expr: IrExpr): IrStmt => ({ loc, kind: "exprStmt", expr });
const libCall = (fnName: string, args: IrExpr[]): IrStmt =>
  stmt({ loc, kind: "libCall", fn: fnName, args, type: VOID } as IrExpr);
const ret = (value: IrExpr | null): IrStmt => ({ loc, kind: "return", value });
const fn = (
  name: string,
  params: { id: string; type?: IrType }[],
  body: IrStmt[],
  returnType: IrType = VOID,
): IrFunction => ({
  loc,
  name,
  params: params.map((p) => ({ localId: p.id, name: p.id, type: p.type ?? F64 })),
  locals: params.map((p) => ({ id: p.id, name: p.id, type: p.type ?? F64, mutable: true })),
  returnType,
  body,
});
const cls = (name: string, fields: string[], base?: string): IrClassDef => ({
  loc,
  name,
  ...(base ? { base } : {}),
  fields: fields.map((field) => ({ name: field, type: F64 })),
});
const ctor = (className: string, fields: string[]): IrFunction =>
  fn(
    `%${className}.constructor`,
    [{ id: "this", type: obj(className) }, ...fields.map((f) => ({ id: f }))],
    fields.map((f) => set(ref("this", obj(className)), className, f, ref(f))),
  );
const newOf = (className: string, args: IrExpr[]): IrExpr => ({
  loc,
  kind: "new",
  className,
  args,
  type: obj(className),
});
const mod = (classes: IrClassDef[], functions: IrFunction[]): IrModule => ({
  irVersion: 17,
  sourceFile: "test.ts",
  entry: "%main",
  classes,
  functions: [fn("%main", [], []), ...functions],
  records: [],
  unions: [],
  globals: [],
});

test("proves fields through constructor parameter chains and rejects a fractional caller", () => {
  const classes = [cls("T", ["flags", "id"])];
  const make = fn(
    "make",
    [{ id: "f" }],
    [ret(newOf("T", [bin("|", ref("f"), num(4)), num(1)]))],
    obj("T"),
  );
  const int = mod(classes, [
    ctor("T", ["flags", "id"]),
    make,
    fn("use", [], [stmt(call("make", [num(3)], obj("T")))]),
  ]);
  const slots = analyzeInt32Slots(int);
  expect(slots.isField("T", "flags")).toBe(true);
  expect(slots.isField("T", "id")).toBe(true);
  // Narrowed from non-negative int32 to the only argument passed.
  expect(slots.facts("make").params?.get("f")).toEqual({ min: 3, max: 3 });

  const fraction = fn("frac", [], [stmt(newOf("T", [num(1), num(0.5)]))]);
  const mixed = analyzeInt32Slots(mod(classes, [ctor("T", ["flags", "id"]), make, fraction]));
  expect(mixed.isField("T", "flags")).toBe(true);
  expect(mixed.isField("T", "id")).toBe(false);
  expect(mixed.reasons.get("field:T\0id")).toMatch(/not int32/);
});

test("subclass writes share the base field and ++ disqualifies it", () => {
  const classes = [cls("Base", ["x", "y"]), cls("Sub", ["x", "y"], "Base")];
  const self = ref("s", obj("Sub"));
  const functions = [
    fn(
      "init",
      [{ id: "s", type: obj("Sub") }],
      [
        set(self, "Sub", "x", bin("+", get(self, "Sub", "x"), num(1))),
        set(self, "Base", "y", num(2)),
        stmt({
          loc,
          kind: "fieldIncDec",
          obj: self,
          className: "Sub",
          field: "y",
          op: "+",
          prefix: true,
          type: F64,
        } as IrExpr),
      ],
    ),
  ];
  const slots = analyzeInt32Slots(mod(classes, functions));
  expect(slots.family("Sub", "x")).toBe("Base\0x");
  expect(slots.isField("Base", "x")).toBe(false);
  expect(slots.isField("Base", "y")).toBe(false);
  expect(slots.reasons.get("field:Base\0y")).toMatch(/\+\+/);
});

test("a generic instantiation proves its own number fields, independently of another's", () => {
  // The lowering erases a generic family to a field-less class and gives each
  // instantiation every field its own class uses.
  const instantiation: IrClassDef = {
    ...cls("Box<hash>", ["count", "value"]),
    base: "Box",
    genericOf: "Box",
  };
  const erased = cls("Box", []);
  const functions = [
    fn(
      "%Box<hash>.constructor",
      [{ id: "this", type: obj("Box<hash>") }, { id: "v" }],
      [
        set(ref("this", obj("Box<hash>")), "Box<hash>", "value", bin("|", ref("v"), num(0))),
        set(ref("this", obj("Box<hash>")), "Box<hash>", "count", num(1)),
      ],
    ),
    fn("use", [], [stmt(newOf("Box<hash>", [num(4)]))]),
  ];
  const slots = analyzeInt32Slots(mod([erased, instantiation], functions));
  expect(slots.isField("Box<hash>", "value")).toBe(true);
  expect(slots.isField("Box<hash>", "count")).toBe(true);
  expect(slots.family("Box<hash>", "count")).toBe("Box<hash>\0count");

  // Another instantiation's fractional write drops only its own family.
  const other: IrClassDef = {
    ...cls("Box<text>", ["count", "value"]),
    base: "Box",
    genericOf: "Box",
  };
  const fractional = fn(
    "%Box<text>.constructor",
    [{ id: "this", type: obj("Box<text>") }],
    [set(ref("this", obj("Box<text>")), "Box<text>", "count", num(0.5))],
  );
  const mixed = analyzeInt32Slots(mod([erased, instantiation, other], [...functions, fractional]));
  expect(mixed.isField("Box<text>", "count")).toBe(false);
  expect(mixed.reasons.get("field:Box<text>\0count")).toMatch(/not int32/);
  expect(mixed.isField("Box<hash>", "count")).toBe(true);
  expect(mixed.isField("Box<hash>", "value")).toBe(true);
});

test("results are proven per return and parameters of escaping functions stay unknown", () => {
  const functions = [
    fn("bits", [{ id: "n" }], [ret(bin("&", ref("n"), num(255)))], F64),
    fn("half", [{ id: "n" }], [ret(bin("/", ref("n"), num(2)))], F64),
    fn("cb", [{ id: "n" }], [ret(ref("n"))], F64),
    fn(
      "user",
      [],
      [
        stmt(call("bits", [num(1)])),
        stmt(call("half", [num(1)])),
        stmt(call("cb", [num(1)])),
        stmt({ loc, kind: "closure", fnName: "cb", captures: [], type: DYN }),
      ],
    ),
  ];
  const slots = analyzeInt32Slots(mod([], functions));
  // Narrowed to `n & 255`; each bound narrows once, so the later fact that
  // n is only ever 1 does not narrow it again.
  expect(slots.facts("user").call?.("bits")).toEqual({ min: 0, max: 255 });
  expect(slots.facts("user").call?.("half")).toBeNull();
  expect(slots.facts("bits").params?.has("n")).toBe(true);
  expect(slots.facts("cb").params).toBeUndefined();
});

test("virtual dispatch targets keep unknown parameters", () => {
  const classes = [cls("A", []), cls("B", [], "A")];
  const recv = ref("a", obj("A"));
  const functions = [
    fn("%A.m", [{ id: "this", type: obj("A") }, { id: "n" }], []),
    fn("%B.m", [{ id: "this", type: obj("B") }, { id: "n" }], []),
    fn("%A.direct", [{ id: "this", type: obj("A") }, { id: "n" }], []),
    fn(
      "user",
      [{ id: "a", type: obj("A") }],
      [
        stmt({
          loc,
          kind: "virtualCall",
          className: "A",
          method: "m",
          args: [recv, num(1)],
          type: VOID,
        }),
        stmt(call("%A.direct", [recv, num(1)], VOID)),
      ],
    ),
  ];
  const slots = analyzeInt32Slots(mod(classes, functions));
  expect(slots.facts("%A.m").params).toBeUndefined();
  expect(slots.facts("%B.m").params).toBeUndefined();
  expect(slots.facts("%A.direct").params?.has("n")).toBe(true);
});

test("dynamic stores disqualify the field names they can reach", () => {
  const classes = [cls("C", ["a", "b"]), cls("Hidden", ["c"])];
  const view: IrExpr = { loc, kind: "dynFrom", value: ref("o", obj("C")), type: DYN };
  const write = (fnName: string, args: IrExpr[]): IrStmt =>
    stmt({ loc, kind: "libCall", fn: fnName, args, type: VOID } as IrExpr);
  const program = (store: IrStmt): IrModule =>
    mod(classes, [
      fn(
        "init",
        [
          { id: "o", type: obj("C") },
          { id: "h", type: obj("Hidden") },
        ],
        [
          set(ref("o", obj("C")), "C", "a", num(1)),
          set(ref("o", obj("C")), "C", "b", num(2)),
          set(ref("h", obj("Hidden")), "Hidden", "c", num(3)),
          store,
        ],
      ),
    ]);
  const strLit = (value: string): IrExpr => ({ loc, kind: "strLit", value, type: STRING });

  // The value decides: a store that can hold any dynamic value keeps the
  // field a double, and one that only ever writes a proven int32 keeps it.
  const anyValue: IrExpr = { loc, kind: "varRef", localId: "v", type: DYN };
  const named = analyzeInt32Slots(program(write("dyn.keySet", [view, strLit("a"), anyValue])));
  expect([named.isField("C", "a"), named.isField("C", "b"), named.isField("Hidden", "c")]).toEqual([
    false,
    true,
    true,
  ]);
  const int32Stored = analyzeInt32Slots(
    program(
      write("dyn.keySet", [view, strLit("a"), { loc, kind: "dynFrom", value: num(0), type: DYN }]),
    ),
  );
  expect([
    int32Stored.isField("C", "a"),
    int32Stored.isField("C", "b"),
    int32Stored.isField("Hidden", "c"),
  ]).toEqual([true, true, true]);
  const fractional = analyzeInt32Slots(
    program(
      write("dyn.keySet", [
        view,
        strLit("a"),
        { loc, kind: "dynFrom", value: num(1.5), type: DYN },
      ]),
    ),
  );
  expect([fractional.isField("C", "a"), fractional.isField("C", "b")]).toEqual([false, true]);
  const computed = analyzeInt32Slots(program(write("dyn.keySetComputed", [view, view, view])));
  expect([computed.isField("C", "a"), computed.isField("C", "b")]).toEqual([false, false]);
  // Classes that never reach dynamic code are unaffected by dynamic stores.
  expect(computed.isField("Hidden", "c")).toBe(true);
  const readOnly = analyzeInt32Slots(program(write("dyn.typedRefIs", [view, strLit("object:C")])));
  expect([readOnly.isField("C", "a"), readOnly.isField("C", "b")]).toEqual([true, true]);
  // Reflection that only reads the view (Object.keys/values/entries, for-in,
  // own-key lists, typeof, toString and inspection) stores nothing, nor does
  // creating an object from a prototype, reading a prototype or naming a
  // class prototype for inspection.
  for (const reader of [
    "dyn.objKeys",
    "dyn.objKeyStrings",
    "dyn.objValues",
    "dyn.objEntries",
    "dyn.objEntryPairs",
    "dyn.forInKeys",
    "dyn.forInKeyStrings",
    "dyn.forInStable",
    "dyn.objectTag",
    "dyn.getOwnPropertyNames",
    "dyn.ownKeys",
    "dyn.hasOwn",
    "dyn.toString",
    // TextEncoder.encode's argument conversion (undefined reads as "", every
    // other value through ToString) builds a new string and stores nothing.
    "text.encodeInput",
    "dyn.typeof",
    "insp.dyn",
    "insp.dynS",
    "insp.dynHidden",
    "dyn.objCreate",
    "dyn.getPrototype",
    "dyn.nameClassPrototype",
    // Registering or removing a process event listener stores nothing either.
    "process.onSignal",
    "process.offSignal",
    "process.onUncaughtException",
    "process.offUncaughtException",
    "process.onUnhandledRejection",
    "process.offUnhandledRejection",
    "process.onRejectionHandled",
    "process.offRejectionHandled",
    "process.onWarning",
    "process.offWarning",
  ]) {
    const reflected = analyzeInt32Slots(program(write(reader, [view])));
    expect([reader, reflected.isField("C", "a"), reflected.isField("C", "b")]).toEqual([
      reader,
      true,
      true,
    ]);
  }
  // The dynamic operators convert their operands to primitives and build a
  // new value; they store nothing into the view.
  for (const [operator, args] of [
    ["dyn.add", [view, strLit("|")]],
    ["dyn.arithmetic", [view, num(2), strLit("*")]],
    ["dyn.bitwise", [view, num(1), strLit("|")]],
    ["dyn.toNumeric", [view]],
    ["dyn.toNumberCoerce", [view]],
    ["dyn.increment", [view, { loc, kind: "boolLit", value: true, type: BOOL }]],
  ] as const) {
    const converted = analyzeInt32Slots(program(write(operator, [...args])));
    expect([operator, converted.isField("C", "a"), converted.isField("C", "b")]).toEqual([
      operator,
      true,
      true,
    ]);
  }
});

test("an Error subclass constructor forwarding dynamic arguments stores no class fields", () => {
  // `class E extends Error {}` forwards its arguments into the builtin
  // initializer; an unrelated class exposed to dynamic code keeps i32 fields.
  const classes = [cls("C", ["a"]), cls("E", [])];
  const view: IrExpr = { loc, kind: "dynFrom", value: ref("o", obj("C")), type: DYN };
  const libCall = (fnName: string, args: IrExpr[]): IrStmt =>
    stmt({ loc, kind: "libCall", fn: fnName, args, type: VOID } as IrExpr);
  const slots = analyzeInt32Slots(
    mod(classes, [
      fn(
        "init",
        [
          { id: "o", type: obj("C") },
          { id: "e", type: obj("E") },
          { id: "message", type: DYN },
          { id: "options", type: DYN },
        ],
        [
          set(ref("o", obj("C")), "C", "a", num(1)),
          libCall("dyn.typedRefIs", [
            view,
            { loc, kind: "strLit", value: "object:C", type: STRING },
          ]),
          libCall("error.ctorOptions", [
            ref("e", obj("E")),
            ref("message", DYN),
            ref("options", DYN),
          ]),
        ],
      ),
    ]),
  );
  expect(slots.isField("C", "a")).toBe(true);
});

test("Buffer.from over an ArrayBuffer range and Buffer as a value keep class fields int32", () => {
  // `Buffer.from(view.buffer, offset, length)` passes its operands as
  // checked values, and a program that reads the Buffer function's value
  // installs it in %main; neither stores into a class instance.
  const classes = [cls("C", ["a"])];
  const view: IrExpr = { loc, kind: "dynFrom", value: ref("o", obj("C")), type: DYN };
  const libCall = (fnName: string, args: IrExpr[], type: IrType = VOID): IrStmt =>
    stmt({ loc, kind: "libCall", fn: fnName, args, type } as IrExpr);
  const slots = analyzeInt32Slots(
    mod(classes, [
      fn(
        "load",
        [
          { id: "o", type: obj("C") },
          { id: "storage", type: DYN },
        ],
        [
          set(ref("o", obj("C")), "C", "a", num(1)),
          libCall("dyn.typedRefIs", [
            view,
            { loc, kind: "strLit", value: "object:C", type: STRING },
          ]),
          libCall("buffer.installValue", []),
          libCall("buffer.constructor", [], DYN),
          libCall(
            "buffer.poolFromDynRange",
            [ref("storage", DYN), num(2), num(4)].map((arg): IrExpr =>
              arg.type.kind === "dyn" ? arg : { loc, kind: "dynFrom", value: arg, type: DYN },
            ),
          ),
          libCall("buffer.poolFromDynOffset", [
            ref("storage", DYN),
            {
              loc,
              kind: "dynFrom",
              value: num(2),
              type: DYN,
            },
          ]),
        ],
      ),
    ]),
  );
  expect(slots.isField("C", "a")).toBe(true);
});

test("captured bindings share one proof across the declaring function and its closures", () => {
  const closure: IrExpr = { loc, kind: "closure", fnName: "inner", captures: ["s"], type: DYN };
  const outer = (): IrFunction => ({
    ...fn("outer", [{ id: "s" }], [stmt(closure)]),
    locals: [{ id: "s", name: "s", type: F64, mutable: true, boxed: true }],
  });
  const inner = (body: IrStmt[]): IrFunction => ({
    ...fn("inner", [], body),
    captures: [{ localId: "c", name: "s", type: F64 }],
    locals: [{ id: "c", name: "s", type: F64, mutable: true, boxed: true }],
  });
  const caller = fn("caller", [], [stmt(call("outer", [num(5)], VOID))]);
  const read = inner([ret(null)]);
  const proven = analyzeInt32Slots(mod([], [outer(), read, caller]));
  // Every write (the parameter's only argument, 5) is a non-negative int32.
  expect(proven.facts("inner").boxed?.("c")).toEqual({ min: 0, max: 2147483647 });
  expect(proven.facts("outer").boxed?.("s")).toEqual({ min: 0, max: 2147483647 });
  // A negative argument widens the parameter and its box to int32.
  const negative = fn("caller", [], [stmt(call("outer", [num(-5)], VOID))]);
  const widened = analyzeInt32Slots(mod([], [outer(), read, negative]));
  expect(widened.facts("inner").boxed?.("c")).toEqual({ min: -2147483648, max: 2147483647 });
  expect(widened.facts("outer").params?.get("s")).toEqual({ min: -5, max: -5 });

  const store = inner([{ loc, kind: "assign", localId: "c", value: bin("/", ref("c"), num(2)) }]);
  const stored = analyzeInt32Slots(mod([], [outer(), store, caller]));
  expect(stored.facts("outer").boxed?.("s") ?? null).toBeNull();
  expect(stored.reasons.get(`box:${stored.boxGroup("outer", "s")}`)).toMatch(/inner/);

  const fraction = fn("caller", [], [stmt(call("outer", [num(0.5)], VOID))]);
  expect(
    analyzeInt32Slots(mod([], [outer(), read, fraction]))
      .facts("inner")
      .boxed?.("c") ?? null,
  ).toBeNull();
});

test("non-negative parameter and result facts carry remainders through calls", () => {
  // step(x, n) = (x * 31 + n) % 1000003 proves a result only while x and n
  // cannot be negative; the caller feeds a result back in.
  const step = fn(
    "step",
    [{ id: "x" }, { id: "n" }],
    [ret(bin("%", bin("+", bin("*", ref("x"), num(31)), ref("n")), num(1000003)))],
    F64,
  );
  const caller = (first: number) =>
    fn("caller", [], [stmt(call("step", [call("step", [num(first), num(2)]), num(4)]))]);
  const proven = analyzeInt32Slots(mod([], [step, caller(1)]));
  // Proven at non-negative int32, then narrowed to the values written: the
  // remainder's range, x's arguments (1 and a result) and n's (2 and 4).
  expect(proven.facts("caller").call?.("step")).toEqual({ min: 0, max: 1000002 });
  expect(proven.facts("step").params?.get("x")).toEqual({ min: 0, max: 1000002 });
  expect(proven.facts("step").params?.get("n")).toEqual({ min: 2, max: 4 });
  // One negative argument widens x to int32, after which the remainder
  // may be negative or -0: no result fact, and the fed-back x fails too.
  const widened = analyzeInt32Slots(mod([], [step, caller(-1)]));
  expect(widened.facts("caller").call?.("step") ?? null).toBeNull();
  expect(widened.facts("step").params?.get("x") ?? null).toBeNull();
  expect(widened.facts("step").params?.get("n")).toEqual({ min: 2, max: 4 });
});

test("worker builds specialize int32 fields like ordinary executables", () => {
  const program = mod(
    [cls("T", ["x"])],
    [fn("init", [{ id: "t", type: obj("T") }], [set(ref("t", obj("T")), "T", "x", num(1))])],
  );
  expect(analyzeInt32Slots(program).isField("T", "x")).toBe(true);
  expect(analyzeInt32Slots({ ...program, workers: true }).isField("T", "x")).toBe(true);
});

test("counting-down recursion proves its parameter from the call-site ranges", () => {
  // count(d) = d === 0 ? 0 : count(d - 1): `d - 1` leaves int32 only for
  // the smallest int32, which no call passes.
  const count = fn(
    "count",
    [{ id: "d" }],
    [ret(cond(cmp("===", ref("d"), num(0)), num(0), call("count", [bin("-", ref("d"), num(1))])))],
    F64,
  );
  // even/odd count down through each other.
  const even = fn(
    "even",
    [{ id: "n" }],
    [ret(cond(cmp("!==", ref("n"), num(0)), call("odd", [bin("-", ref("n"), num(1))]), num(1)))],
    F64,
  );
  const odd = fn(
    "odd",
    [{ id: "n" }],
    [ret(cond(cmp("!==", ref("n"), num(0)), call("even", [bin("-", ref("n"), num(1))]), num(0)))],
    F64,
  );
  const user = (args: number[]): IrFunction =>
    fn(
      "user",
      [],
      args.flatMap((a) => [stmt(call("count", [num(a)])), stmt(call("even", [num(a)]))]),
    );
  const slots = analyzeInt32Slots(mod([], [count, even, odd, user([18, 3])]));
  // Under the non-negative assumption `d - 1` after `d !== 0` stays one.
  // Narrowing moves the upper bound once (to the largest `d - 1`) and then
  // stops instead of walking it down one step per round.
  for (const [name, id] of [
    ["count", "d"],
    ["even", "n"],
    ["odd", "n"],
  ] as const)
    expect(slots.facts(name).params?.get(id)).toEqual({ min: 0, max: 2147483646 });

  // Counting up from a negative start fails both assumptions (`d + 1`
  // leaves int32 for the largest one); the call-site ranges prove it.
  const up = fn(
    "up",
    [{ id: "d" }],
    [ret(cond(cmp("===", ref("d"), num(0)), num(0), call("up", [bin("+", ref("d"), num(1))])))],
    F64,
  );
  const rising = analyzeInt32Slots(mod([], [up, fn("user", [], [stmt(call("up", [num(-18)]))])]));
  expect(rising.facts("up").params?.get("d")).toEqual({ min: -18, max: 0 });
  // The same with the caller first, so the fixpoint analyzes it after the
  // parameter dropped: the narrowing still sees its argument.
  const callerFirst = analyzeInt32Slots(
    mod([], [fn("user", [], [stmt(call("up", [num(-18)]))]), up]),
  );
  expect(callerFirst.facts("up").params?.get("d")).toEqual({ min: -18, max: 0 });

  // A negative start counts down past the smallest int32.
  const negative = analyzeInt32Slots(mod([], [count, even, odd, user([18, -1])]));
  expect(negative.facts("count").params?.has("d") ?? false).toBe(false);
  expect(negative.facts("even").params?.has("n") ?? false).toBe(false);
  // A fraction never reaches the parameter either.
  const fraction = analyzeInt32Slots(mod([], [count, even, odd, user([0.5])]));
  expect(fraction.facts("count").params?.has("d") ?? false).toBe(false);
});

test("narrowed divisor facts prove remainders only while every divisor is positive", () => {
  // rem(a, m) = (a * 33 + 1) % m: at non-negative int32 the divisor may be
  // 0 (NaN), so only the values the call sites pass prove a result.
  const rem = fn(
    "rem",
    [{ id: "a" }, { id: "m" }],
    [ret(bin("%", bin("+", bin("*", ref("a"), num(33)), num(1)), ref("m")))],
    F64,
  );
  const caller = (divisors: number[]): IrFunction =>
    fn(
      "caller",
      [],
      divisors.map((m, i) => stmt(call("rem", [num(i + 5), num(m)]))),
    );
  const positive = analyzeInt32Slots(mod([], [rem, caller([1000003, 97])]));
  expect(positive.facts("rem").params?.get("m")).toEqual({ min: 97, max: 1000003 });
  // The result the level dropped is revived: a is 5 or 6, so `a * 33 + 1`
  // is at most 199 and so is the remainder.
  expect(positive.facts("caller").call?.("rem")).toEqual({ min: 0, max: 199 });
  // One zero divisor anywhere: the remainder may be NaN, so no result fact.
  const zero = analyzeInt32Slots(mod([], [rem, caller([1000003, 0])]));
  expect(zero.facts("rem").params?.get("m")).toEqual({ min: 0, max: 1000003 });
  expect(zero.facts("caller").call?.("rem") ?? null).toBeNull();
  expect(zero.reasons.get("ret:rem")).toMatch(/not int32/);
});

/** A module with one number global `state`: its initializer assigns `init`
 * inside an unlabeled block, as a declaration does, and `step` writes
 * `write(l)` with `l` the global's value. */
function globalModule(
  init: IrExpr | null,
  write: (l: IrExpr) => IrExpr,
  extra: IrStmt[] = [],
): IrModule {
  const state = "%g.e.state";
  const block: IrStmt = {
    loc,
    kind: "block",
    body: init ? [{ loc, kind: "assign", localId: state, value: init }] : [],
  };
  const step = fn(
    "step",
    [],
    [
      { loc, kind: "varDecl", localId: "l", init: ref(state) },
      { loc, kind: "assign", localId: state, value: write(ref("l")) },
      ...extra,
    ],
  );
  step.locals.push({ id: "l", name: "l", type: F64, mutable: true });
  const m = mod([], [fn("%init.0", [], [block]), step]);
  m.globals = [{ id: state, name: "state", type: F64, mutable: true }];
  return m;
}

test("proves a module global non-negative through every write", () => {
  const m = globalModule(num(42), (l) =>
    bin("%", bin("+", bin("*", l, num(3877)), num(29573)), num(139968)),
  );
  const slots = analyzeInt32Slots(m);
  expect(slots.hasGlobal("%g.e.state")).toBe(true);
  expect(slots.facts("step").locals?.("%g.e.state")).toEqual({ min: 0, max: 2147483647 });
  // A write that may be negative keeps the int32 fact without the sign.
  const signed = analyzeInt32Slots(
    globalModule(num(42), (l) => bin("-", bin("&", l, num(255)), num(128))),
  );
  expect(signed.facts("step").locals?.("%g.e.state")).toEqual({
    min: -2147483648,
    max: 2147483647,
  });
});

test("drops module globals with a write the fixpoint cannot prove", () => {
  const fraction = analyzeInt32Slots(globalModule(num(42), (l) => bin("/", l, num(2))));
  expect(fraction.hasGlobal("%g.e.state")).toBe(false);
  expect(fraction.reasons.get("global:%g.e.state")).toBe("write in step is not int32");
  expect(fraction.facts("step").locals?.("%g.e.state") ?? null).toBeNull();
  // ++/-- writes, and a global its initializer does not assign, are no candidates.
  const increment = globalModule(num(42), (l) => l, [
    stmt({ loc, kind: "incDec", op: "+", prefix: false, localId: "%g.e.state", type: F64 }),
  ]);
  expect(analyzeInt32Slots(increment).hasGlobal("%g.e.state")).toBe(false);
  expect(analyzeInt32Slots(globalModule(null, (l) => l)).hasGlobal("%g.e.state")).toBe(false);
  // An Int32 contract already covers its global.
  const contract = globalModule(num(42), (l) => l);
  contract.contracts = { int32Locals: ["\0%g.e.state"] } as NonNullable<IrModule["contracts"]>;
  expect(analyzeInt32Slots(contract).hasGlobal("%g.e.state")).toBe(false);
});

test("proves a shared field-store DAG once per field", () => {
  // A layer stores the preceding field twice, so a proof without a memo
  // rechecks every lower layer once per path and doubles at each layer. The
  // array-length write forces the proof for the top field.
  const depth = 30;
  const names = Array.from({ length: depth + 1 }, (_, i) => `f${i}`);
  const holder = ref("holder", obj("Holder"));
  // Reads are counted instead of timed: the memoized proof reads the fixture's
  // 61 field expressions a fixed few hundred times at most, while a proof
  // without the memo follows 2^30 paths. The limit stops that regression at
  // once instead of after a second of work.
  const readLimit = 300;
  let fieldReads = 0;
  const fieldValue = (field: string): IrExpr => ({
    loc,
    kind: "fieldGet",
    obj: holder,
    className: "Holder",
    get field() {
      fieldReads++;
      if (fieldReads > readLimit)
        throw new Error(`field reads passed ${readLimit} proving a ${depth}-layer chain`);
      return field;
    },
    type: DYN,
  });
  const body: IrStmt[] = [
    set(holder, "Holder", names[0]!, { loc, kind: "arrayLit", elems: [], type: DYN }),
  ];
  for (let i = 1; i < names.length; i++) {
    body.push(set(holder, "Holder", names[i]!, fieldValue(names[i - 1]!)));
    body.push(set(holder, "Holder", names[i]!, fieldValue(names[i - 1]!)));
  }
  body.push(
    stmt({
      loc,
      kind: "libCall",
      fn: "dyn.arrayLengthSet",
      args: [
        fieldValue(names[depth]!),
        { loc, kind: "strLit", value: "length", type: STRING },
        num(0),
      ],
      type: VOID,
    }),
  );
  const stores = dynamicFieldStores(
    mod([cls("Holder", names)], [fn("use", [{ id: "holder", type: obj("Holder") }], body)]),
  );
  expect(stores.all).toBe(false);
  // Every store into the chain holds an array, so the length write is
  // array-only and does not name the property.
  expect(stores.names.has("length")).toBe(false);
  expect(fieldReads).toBeLessThanOrEqual(readLimit);
});

test("proves a chained field store graph once per field", () => {
  // Each layer stores the previous layer's field twice, so a proof that
  // re-walked every store would take 2^layer visits. The empty-array base
  // makes every layer a real array.
  const chained = (layers: number, base: IrExpr): IrModule => {
    const fields = Array.from({ length: layers + 1 }, (_, i) => `f${i}`);
    const self = (): IrExpr => ref("this", obj("Chain"));
    const ctor = fn(
      "%Chain.constructor",
      [{ id: "this", type: obj("Chain") }],
      [set(self(), "Chain", "f0", base)],
    );
    const body: IrStmt[] = [];
    for (let i = 1; i <= layers; i++) {
      body.push(set(self(), "Chain", `f${i}`, get(self(), "Chain", `f${i - 1}`)));
      body.push(set(self(), "Chain", `f${i}`, get(self(), "Chain", `f${i - 1}`)));
    }
    const init = fn("%Chain.init", [{ id: "this", type: obj("Chain") }], body);
    const lengthWrite = fn(
      "%use",
      [],
      [
        stmt({
          loc,
          kind: "libCall",
          fn: "dyn.arrayLengthSet",
          // The write's receiver and value are checked-dynamic in the IR the
          // lowering produces for a dyn-typed receiver.
          args: [
            { ...get(self(), "Chain", `f${layers}`), type: DYN } as IrExpr,
            { loc, kind: "strLit", value: "length", type: STRING },
            { ...num(3), type: DYN } as IrExpr,
          ],
          type: VOID,
        } as IrExpr),
      ],
    );
    return mod([cls("Chain", fields)], [ctor, init, lengthWrite]);
  };
  const arrayBase: IrExpr = { loc, kind: "dynArrLit", elems: [], type: DYN };
  const proven = dynamicFieldStores(chained(30, arrayBase));
  expect(proven.all).toBe(false);
  // The receiver is proven a real array, so its length write is not a
  // dynamic property store.
  expect(proven.names.has("length")).toBe(false);
  // A base that is not an array keeps the conservative answer.
  const other = dynamicFieldStores(chained(30, num(0)));
  expect(other.names.has("length")).toBe(true);
});

test("a dynamic store of a literal outside the signed int32 range keeps the field a double", () => {
  // The slot holds exactly [-2^31, 2^31-1]: a store of any other literal
  // would make the live view's exact-value check trap at run time.
  const classes = [cls("C", ["a"])];
  const program = (value: number): IrModule => {
    const view: IrExpr = { loc, kind: "dynFrom", value: ref("o", obj("C")), type: DYN };
    return mod(classes, [
      fn(
        "init",
        [{ id: "o", type: obj("C") }],
        [
          set(ref("o", obj("C")), "C", "a", num(1)),
          libCall("dyn.keySet", [
            view,
            { loc, kind: "strLit", value: "a", type: STRING },
            { loc, kind: "dynFrom", value: num(value), type: DYN },
          ]),
        ],
      ),
    ]);
  };
  expect(analyzeInt32Slots(program(2147483647)).isField("C", "a")).toBe(true);
  expect(analyzeInt32Slots(program(-2147483648)).isField("C", "a")).toBe(true);
  for (const outside of [2147483648, 4294967295, -2147483649, 2 ** 53 - 1, -0]) {
    expect([outside, analyzeInt32Slots(program(outside)).isField("C", "a")]).toEqual([
      outside,
      false,
    ]);
  }
});

test("a parameter the helper rebinds does not prove a dynamic store", () => {
  const classes = [cls("C", ["a"])];
  const program = (rewrite: (fn: IrFunction) => void): IrModule => {
    const view: IrExpr = { loc, kind: "dynFrom", value: ref("l", obj("C")), type: DYN };
    const store = fn(
      "%store",
      [
        { id: "l", type: obj("C") },
        { id: "v", type: DYN },
      ],
      [
        libCall("dyn.keySet", [
          view,
          { loc, kind: "strLit", value: "a", type: STRING },
          ref("v", DYN),
        ]),
      ],
    );
    rewrite(store);
    return mod(classes, [
      store,
      fn(
        "init",
        [{ id: "o", type: obj("C") }],
        [
          set(ref("o", obj("C")), "C", "a", num(1)),
          stmt(
            call(
              "%store",
              [ref("o", obj("C")), { loc, kind: "dynFrom", value: num(7), type: DYN }],
              VOID,
            ),
          ),
        ],
      ),
    ]);
  };
  // A helper that only reads the parameter keeps the proof.
  expect(analyzeInt32Slots(program(() => {})).isField("C", "a")).toBe(true);
  const writes: [string, (fn: IrFunction) => void][] = [
    [
      "assign",
      (fn) =>
        fn.body.unshift({
          loc,
          kind: "assign",
          localId: "v",
          value: { loc, kind: "dynFrom", value: num(1.5), type: DYN },
        }),
    ],
    [
      "compound",
      (fn) =>
        fn.body.unshift(
          stmt({
            loc,
            kind: "assignExpr",
            localId: "v",
            value: { loc, kind: "dynFrom", value: num(1), type: DYN },
            type: DYN,
          }),
        ),
    ],
    [
      "increment",
      (fn) =>
        fn.body.unshift(
          stmt({ loc, kind: "incDec", op: "+", prefix: false, localId: "v", type: DYN }),
        ),
    ],
    [
      "for-of",
      (fn) =>
        fn.body.unshift({
          loc,
          kind: "forOf",
          localId: "v",
          iterable: { loc, kind: "dynArrLit", elems: [], type: DYN },
          body: [],
        }),
    ],
    [
      "captured",
      (fn) => {
        fn.locals.find((local) => local.id === "v")!.boxed = true;
      },
    ],
  ];
  for (const [what, rewrite] of writes)
    expect([what, analyzeInt32Slots(program(rewrite)).isField("C", "a")]).toEqual([what, false]);
});

test("a proven computed-key store does not hide a fractional array-length store", () => {
  // The array-length store names `length`; the computed-key store names every
  // field and writes a proven int32.
  const classes = [cls("C", ["length"])];
  const program = (lengthWrite: boolean): IrModule => {
    const view: IrExpr = { loc, kind: "dynFrom", value: ref("o", obj("C")), type: DYN };
    const arr = ref("arr", DYN);
    return mod(classes, [
      fn(
        "init",
        [
          { id: "o", type: obj("C") },
          { id: "arr", type: DYN },
          { id: "k", type: DYN },
        ],
        [
          set(ref("o", obj("C")), "C", "length", num(1)),
          { loc, kind: "assign", localId: "arr", value: ref("k", DYN) },
          libCall("dyn.keySetComputed", [
            view,
            ref("k", DYN),
            { loc, kind: "dynFrom", value: num(0), type: DYN },
          ]),
          ...(lengthWrite
            ? [
                libCall("dyn.arrayLengthSet", [
                  arr,
                  { loc, kind: "strLit", value: "length", type: STRING },
                  { loc, kind: "dynFrom", value: num(1.5), type: DYN },
                ]),
              ]
            : []),
        ],
      ),
    ]);
  };
  // The computed-key store writes a proven int32, so on its own it keeps the field.
  expect(analyzeInt32Slots(program(false)).isField("C", "length")).toBe(true);
  // The array-length store's own fractional value still decides it.
  expect(analyzeInt32Slots(program(true)).isField("C", "length")).toBe(false);
});

test("a virtual call through a base class reaches an override's parameter", () => {
  // `%Sub.store` has one direct call with an int32, and a base-typed virtual
  // call can reach the same override with any number. Following only the
  // direct calls would mistake the parameter for the int32 one.
  const classes = [cls("Base", []), cls("Sub", [], "Base"), cls("C", ["a"])];
  const view: IrExpr = { loc, kind: "dynFrom", value: ref("c", obj("C")), type: DYN };
  const store = fn(
    "%Sub.store",
    [
      { id: "self", type: obj("Sub") },
      { id: "c", type: obj("C") },
      { id: "v", type: DYN },
    ],
    [
      libCall("dyn.keySet", [
        view,
        { loc, kind: "strLit", value: "a", type: STRING },
        ref("v", DYN),
      ]),
    ],
  );
  const module = mod(classes, [
    store,
    fn(
      "init",
      [
        { id: "s", type: obj("Sub") },
        { id: "c", type: obj("C") },
      ],
      [
        set(ref("c", obj("C")), "C", "a", num(1)),
        stmt(
          call(
            "%Sub.store",
            [
              ref("s", obj("Sub")),
              ref("c", obj("C")),
              { loc, kind: "dynFrom", value: num(7), type: DYN },
            ],
            VOID,
          ),
        ),
        stmt({
          loc,
          kind: "virtualCall",
          className: "Base",
          method: "store",
          args: [
            ref("s", obj("Sub")),
            ref("c", obj("C")),
            { loc, kind: "dynFrom", value: num(1.5), type: DYN },
          ],
          type: VOID,
        } as IrExpr),
      ],
    ),
  ]);
  expect(analyzeInt32Slots(module).isField("C", "a")).toBe(false);
});

test("a constructor parameter is proven only from every new and super() caller", () => {
  // `%Base.constructor` is called by `super(1)` and by `new Base(2.5)`. The
  // super call alone would prove the parameter an int32.
  const classes = [cls("Base", []), cls("Sub", [], "Base"), cls("C", ["b"])];
  const view: IrExpr = { loc, kind: "dynFrom", value: ref("c", obj("C")), type: DYN };
  const base = fn(
    "%Base.constructor",
    [
      { id: "self", type: obj("Base") },
      { id: "v", type: DYN },
    ],
    [
      libCall("dyn.keySet", [
        view,
        { loc, kind: "strLit", value: "b", type: STRING },
        ref("v", DYN),
      ]),
    ],
  );
  const sub = fn(
    "%Sub.constructor",
    [{ id: "self", type: obj("Sub") }],
    [
      stmt(
        call(
          "%Base.constructor",
          [ref("self", obj("Base")), { loc, kind: "dynFrom", value: num(1), type: DYN }],
          VOID,
        ),
      ),
    ],
  );
  const module = mod(classes, [
    base,
    sub,
    fn(
      "init",
      [
        { id: "c", type: obj("C") },
        { id: "s", type: obj("Sub") },
      ],
      [
        set(ref("c", obj("C")), "C", "b", num(1)),
        stmt(call("%Sub.constructor", [ref("s", obj("Sub"))], VOID)),
        stmt(newOf("Base", [{ loc, kind: "dynFrom", value: num(2.5), type: DYN }])),
      ],
    ),
  ]);
  expect(analyzeInt32Slots(module).isField("C", "b")).toBe(false);
  // The same constructor without the fractional `new` keeps the field.
  const onlyInts = mod(classes, [
    base,
    sub,
    fn(
      "init",
      [
        { id: "c", type: obj("C") },
        { id: "s", type: obj("Sub") },
      ],
      [
        set(ref("c", obj("C")), "C", "b", num(1)),
        stmt(call("%Sub.constructor", [ref("s", obj("Sub"))], VOID)),
        stmt(newOf("Base", [{ loc, kind: "dynFrom", value: num(2), type: DYN }])),
      ],
    ),
  ]);
  expect(analyzeInt32Slots(onlyInts).isField("C", "b")).toBe(true);
});

test("pure OS fs.* calls and primitive-arg fs.readlinkSync* do not mark dynWritesAll, while JS-reaching fs.* calls still do", () => {
  const pathLit: IrExpr = { loc, kind: "strLit", value: "x", type: STRING };
  const utf8Lit: IrExpr = { loc, kind: "strLit", value: "utf8", type: STRING };
  const dynUtf8: IrExpr = { loc, kind: "dynFrom", value: utf8Lit, type: DYN };
  const dynPath: IrExpr = { loc, kind: "dynFrom", value: pathLit, type: DYN };
  const undefLit: IrExpr = { loc, kind: "unitLit", unit: "undefined", type: { kind: "undefinedT" } };
  const nullLit: IrExpr = { loc, kind: "unitLit", unit: "null", type: { kind: "nullT" } };
  const bytesPath: IrExpr = { loc, kind: "dynFrom", value: ref("b", { kind: "bytes", elem: "u8" }), type: DYN };

  // readlinkSync{,Str,Buffer} with known string|u8-bytes path and primitive/absent options.
  for (const name of ["fs.readlinkSync", "fs.readlinkSyncStr", "fs.readlinkSyncBuffer"] as const) {
    for (const opts of [utf8Lit, dynUtf8, undefLit, nullLit]) {
      const m = mod([], [fn("probe", [], [libCall(name, [dynPath, opts])])]);
      const res = dynamicFieldStores(m);
      expect(res.all).toBe(false);
      expect(res.sites).toHaveLength(0);
    }
    const omitted = mod([], [fn("probe", [], [libCall(name, [dynPath])])]);
    expect(dynamicFieldStores(omitted).all).toBe(false);
    const withBytes = mod(
      [],
      [fn("probe", [{ id: "b", type: { kind: "bytes", elem: "u8" } }], [libCall(name, [bytesPath, dynUtf8])])],
    );
    expect(dynamicFieldStores(withBytes).all).toBe(false);
  }

  // Verified PURE_OS entries remain read-only for arbitrary DYN args.
  for (const name of [
    "fs.linkSync",
    "fs.statsFromDyn",
    "fs.fchmodSyncDyn",
    "fs.openDynSync",
    "fs.closeSyncDyn",
  ] as const) {
    const m = mod([], [fn("f", [{ id: "p", type: DYN }], [libCall(name, [ref("p", DYN)])])]);
    expect(dynamicFieldStores(m).all).toBe(false);
  }

  // Non-primitive options or unknown DYN path on readlinkSync* must stay conservative.
  for (const name of ["fs.readlinkSync", "fs.readlinkSyncStr", "fs.readlinkSyncBuffer"] as const) {
    const objOpts = mod(
      [],
      [fn("f", [{ id: "opts", type: DYN }], [libCall(name, [dynPath, ref("opts", DYN)])])],
    );
    expect(dynamicFieldStores(objOpts).all).toBe(true);

    const unknownPath = mod(
      [],
      [fn("f", [{ id: "p", type: DYN }], [libCall(name, [ref("p", DYN), dynUtf8])])],
    );
    expect(dynamicFieldStores(unknownPath).all).toBe(true);
  }

  // Excluded fs.* calls (getters / string coercion / warning listeners / callbacks) must stay conservative
  // when passed unknown DYN arguments.
  for (const name of [
    "fs.statfsSync",
    "fs.existsSyncValue",
    "fs.realpathValue",
    "fs.symlinkSync",
    "fs.statSyncDyn",
    "fs.lstatSyncDyn",
    "fs.fstatSyncDyn",
    "fs.cpSync",
    "fs.readFileSyncDyn",
    "fs.readFileSyncStrOpts",
    "fs.readFileSyncBytesOpts",
  ] as const) {
    const m = mod([], [fn("f", [{ id: "p", type: DYN }], [libCall(name, [pathLit, ref("p", DYN)])])]);
    expect(dynamicFieldStores(m).all).toBe(true);
  }
});

test("wrapped primitive-arg fs.readlinkSync*, fs.symlinkSync, and fs.realpathValue are non-mutating while unknown/ambiguous forms stay conservative", () => {
  const pathLit: IrExpr = { loc, kind: "strLit", value: "/tmp/a", type: STRING };
  const dstLit: IrExpr = { loc, kind: "strLit", value: "/tmp/b", type: STRING };
  const undefLit: IrExpr = { loc, kind: "unitLit", unit: "undefined", type: { kind: "undefinedT" } };
  const nullLit: IrExpr = { loc, kind: "unitLit", unit: "null", type: { kind: "nullT" } };
  const dynStr = (e: IrExpr): IrExpr => ({ loc, kind: "dynFrom", value: e, type: DYN });
  const dynUndef: IrExpr = { loc, kind: "dynFrom", value: undefLit, type: DYN };
  const dynNull: IrExpr = { loc, kind: "dynFrom", value: nullLit, type: DYN };

  // Real lowered IR of `readlinkSync(dst)` where `dst: string` and options is omitted (`dynFrom(unitLit:undefinedT)`).
  for (const name of ["fs.readlinkSync", "fs.readlinkSyncStr", "fs.readlinkSyncBuffer"] as const) {
    const loweredShape = mod(
      [],
      [fn("f", [{ id: "dst", type: STRING }], [libCall(name, [dynStr(ref("dst", STRING)), dynUndef])])],
    );
    expect(dynamicFieldStores(loweredShape).all).toBe(false);

    // Wrapped in seqExpr, ternary, js.toDyn, single-def varRef, and string|undefined union.
    const wrappedArg: IrExpr = {
      loc,
      kind: "seqExpr",
      stmts: [],
      result: {
        loc,
        kind: "ternary",
        cond: { loc, kind: "boolLit", value: true, type: BOOL },
        then: { loc, kind: "libCall", fn: "js.toDyn", args: [pathLit], type: DYN },
        else_: dynStr(dstLit),
        type: DYN,
      },
      type: DYN,
    };
    const unionOptFn: IrFunction = {
      ...fn(
        "f",
        [{ id: "opt", type: { kind: "union", unionId: "uOpt" } }],
        [
          {
            loc,
            kind: "varDecl",
            localId: "p",
            init: wrappedArg,
          },
          libCall(name, [
            ref("p", DYN),
            { loc, kind: "dynFrom", value: ref("opt", { kind: "union", unionId: "uOpt" }), type: DYN },
          ]),
        ],
      ),
      locals: [
        { id: "opt", name: "opt", type: { kind: "union", unionId: "uOpt" }, mutable: true },
        { id: "p", name: "p", type: DYN, mutable: true },
      ],
    };
    const unionOptMod: IrModule = {
      ...mod([], [unionOptFn]),
      unions: [{ id: "uOpt", arms: [STRING, { kind: "undefinedT" }] }],
    };
    expect(dynamicFieldStores(unionOptMod).all).toBe(false);
  }

  // fs.symlinkSync(string, string, string|undefined|null|omitted) and fs.realpathValue(string, string|undefined|null|omitted).
  for (const opt of [undefined, dynUndef, dynNull, dynStr({ loc, kind: "strLit", value: "file", type: STRING })]) {
    const symArgs = opt === undefined ? [dynStr(pathLit), dynStr(dstLit)] : [dynStr(pathLit), dynStr(dstLit), opt];
    expect(dynamicFieldStores(mod([], [fn("s", [], [libCall("fs.symlinkSync", symArgs)])])).all).toBe(false);
    const rpArgs = opt === undefined ? [dynStr(pathLit)] : [dynStr(pathLit), opt];
    expect(dynamicFieldStores(mod([], [fn("r", [], [libCall("fs.realpathValue", rpArgs)])])).all).toBe(false);
  }

  // Negative soundness: multi-assigned local, unknown DYN arg, or object-containing union stays conservative.
  const multiAssignedFn: IrFunction = {
    ...fn(
      "f",
      [{ id: "unk", type: DYN }],
      [
        { loc, kind: "varDecl", localId: "p", init: dynStr(pathLit) },
        { loc, kind: "assign", localId: "p", value: ref("unk", DYN) },
        libCall("fs.readlinkSyncStr", [ref("p", DYN), dynUndef]),
      ],
    ),
    locals: [
      { id: "unk", name: "unk", type: DYN, mutable: true },
      { id: "p", name: "p", type: DYN, mutable: true },
    ],
  };
  const multiAssigned = mod([], [multiAssignedFn]);
  expect(dynamicFieldStores(multiAssigned).all).toBe(true);

  const symUnknownTarget = mod(
    [],
    [fn("s", [{ id: "t", type: DYN }], [libCall("fs.symlinkSync", [ref("t", DYN), dynStr(dstLit), dynUndef])])],
  );
  expect(dynamicFieldStores(symUnknownTarget).all).toBe(true);

  const symUnknownOpt = mod(
    [],
    [fn("s", [{ id: "o", type: DYN }], [libCall("fs.symlinkSync", [dynStr(pathLit), dynStr(dstLit), ref("o", DYN)])])],
  );
  expect(dynamicFieldStores(symUnknownOpt).all).toBe(true);

  const rpUnknownPath = mod(
    [],
    [fn("r", [{ id: "p", type: DYN }], [libCall("fs.realpathValue", [ref("p", DYN), dynUndef])])],
  );
  expect(dynamicFieldStores(rpUnknownPath).all).toBe(true);
});

test("compiler-synthesized class dispatch helpers do not self-bootstrap exposure of unexposed classes, while exposed classes still expose transitive helper results", () => {
  const unexposedCls: IrClassDef = {
    loc,
    name: "Unexposed",
    fields: [
      { name: "x", type: F64 },
      { name: "%dynProperties", type: DYN },
    ],
  };
  const outerCls: IrClassDef = {
    loc,
    name: "Outer",
    fields: [{ name: "%dynProperties", type: DYN }],
  };
  const secretCls: IrClassDef = {
    loc,
    name: "Secret",
    fields: [{ name: "z", type: F64 }],
  };

  // `%class.branchPropertiesLookup:Unexposed` reading `%dynProperties` (toDyn:fieldGet),
  // `%method.receiver:Unexposed` doing dynCheck, and `%dyn.class.keys.1` doing dynCheck fieldSet
  // must NOT expose `Unexposed`.
  const branchLookup: IrFunction = fn(
    "%class.branchPropertiesLookup:Unexposed",
    [{ id: "p.0", type: obj("Unexposed") }],
    [
      {
        loc,
        kind: "return",
        value: { loc, kind: "fieldGet", obj: ref("p.0", obj("Unexposed")), className: "Unexposed", field: "%dynProperties", type: DYN },
      },
    ],
  );
  const methodRecv: IrFunction = fn(
    "%method.receiver:Unexposed",
    [{ id: "p.0", type: DYN }],
    [{ loc, kind: "return", value: { loc, kind: "dynCheck", value: ref("p.0", DYN), type: obj("Unexposed") } }],
  );
  const keysSet: IrFunction = fn(
    "%dyn.class.keys.set0",
    [
      { id: "p.0", type: DYN },
      { id: "p.1", type: STRING },
      { id: "p.2", type: obj("Unexposed") },
      { id: "p.3", type: DYN },
    ],
    [
      {
        loc,
        kind: "fieldSet",
        obj: ref("p.2", obj("Unexposed")),
        className: "Unexposed",
        field: "x",
        value: { loc, kind: "dynCheck", value: ref("p.3", DYN), type: F64 },
      },
    ],
  );
  // `%class.view:Outer:get:secret` boxes `Secret` when `Outer` is exposed.
  const outerView: IrFunction = fn(
    "%class.view:Outer:get:secret",
    [{ id: "this", type: obj("Outer") }],
    [{ loc, kind: "return", value: { loc, kind: "dynFrom", value: { loc, kind: "new", className: "Secret", args: [], type: obj("Secret") }, type: DYN } }],
  );
  // User function passing a DYN arg to a compiled function returning Unexposed must not expose Unexposed.
  const factory: IrFunction = fn("makeUnexposed", [{ id: "raw", type: DYN }], [
    { loc, kind: "return", value: { loc, kind: "new", className: "Unexposed", args: [], type: obj("Unexposed") } },
  ]);
  const mainOnlyUnexposed: IrFunction = fn(
    "main",
    [{ id: "bag", type: DYN }],
    [
      stmt({ loc, kind: "call", callee: "makeUnexposed", args: [ref("bag", DYN)], type: obj("Unexposed") }),
      libCall("dyn.keySetComputed", [ref("bag", DYN), { loc, kind: "strLit", value: "x", type: STRING }, ref("bag", DYN)]),
    ],
  );

  const mUnexposed = mod(
    [unexposedCls, outerCls, secretCls],
    [mainOnlyUnexposed, factory, branchLookup, methodRecv, keysSet, outerView],
  );
  const exp1 = dynamicallyExposedClasses(mUnexposed);
  expect(exp1.all).toBe(false);
  expect(exp1.classes.has("Unexposed")).toBe(false);
  expect(exp1.classes.has("Outer")).toBe(false);
  expect(exp1.classes.has("Secret")).toBe(false);
  const slots1 = new Int32Slots(new Map((mUnexposed.classes ?? []).map((c) => [c.name, c])));
  expect(dynamicStoreWrites(mUnexposed, slots1, undefined, undefined, exp1)).toHaveLength(0);

  // Once `Outer` IS genuinely exposed via user `dynFrom`, `%class.view:Outer:get:secret`
  // transitively exposes `Secret`, while `Unexposed` stays unexposed.
  const mainExposeOuter: IrFunction = fn(
    "main",
    [{ id: "o", type: obj("Outer") }],
    [stmt({ loc, kind: "dynFrom", value: ref("o", obj("Outer")), type: DYN })],
  );
  const mExposedOuter = mod(
    [unexposedCls, outerCls, secretCls],
    [mainExposeOuter, branchLookup, methodRecv, keysSet, outerView],
  );
  const exp2 = dynamicallyExposedClasses(mExposedOuter);
  expect(exp2.classes.has("Outer")).toBe(true);
  expect(exp2.classes.has("Secret")).toBe(true);
  expect(exp2.classes.has("Unexposed")).toBe(false);
});

test("intactUnexposedFormARoots excludes classes whose %class.methodsIntact returns false while keeping Form B intact", () => {
  const fooCls: IrClassDef = {
    loc,
    name: "Foo",
    fields: [{ name: "%dynProperties", type: DYN }],
  };
  const barCls: IrClassDef = {
    loc,
    name: "Bar",
    fields: [{ name: "%dynProperties", type: DYN }],
  };
  const fooMethodsIntact: IrFunction = fn("%class.methodsIntact:Foo", [], [
    { loc, kind: "return", value: { loc, kind: "boolLit", value: false, type: BOOL } },
  ]);
  const barMethodsIntact: IrFunction = fn("%class.methodsIntact:Bar", [], [
    {
      loc,
      kind: "return",
      value: {
        loc,
        kind: "unary",
        op: "!",
        operand: ref("%g.%prototype.created.Bar", BOOL),
        type: BOOL,
      },
    },
  ]);
  const makeFormA = (cls: string): IrExpr => ({
    loc,
    kind: "seqExpr",
    stmts: [
      {
        loc,
        kind: "varDecl",
        localId: "%callbackUnreplaced.0",
        init: {
          loc,
          kind: "logical",
          op: "&&",
          left: {
            loc,
            kind: "dynTest",
            test: "undefined",
            value: { loc, kind: "fieldGet", obj: ref("recv", obj(cls)), className: cls, field: "%dynProperties", type: DYN },
            type: BOOL,
          },
          right: { loc, kind: "call", callee: `%class.methodsIntact:${cls}`, args: [], type: BOOL },
          type: BOOL,
        },
      },
      {
        loc,
        kind: "varDecl",
        localId: "%callbackBag.0",
        init: {
          loc,
          kind: "ternary",
          cond: ref("%callbackUnreplaced.0", BOOL),
          then: { loc, kind: "unitLit", unit: "undefined", type: DYN },
          else_: { loc, kind: "call", callee: `%class.readProperties:${cls}`, args: [ref("recv", obj(cls))], type: DYN },
          type: DYN,
        },
      },
      { loc, kind: "varDecl", localId: "%callbackPresent.0", init: { loc, kind: "boolLit", value: false, type: BOOL } },
      { loc, kind: "varDecl", localId: "%callback.0", init: { loc, kind: "unitLit", unit: "undefined", type: DYN } },
    ],
    result: {
      loc,
      kind: "ternary",
      cond: ref("%callbackUnreplaced.0", BOOL),
      then: num(1),
      else_: num(2),
      type: F64,
    },
    type: F64,
  });
  const makeFormB = (cls: string): IrExpr => ({
    loc,
    kind: "seqExpr",
    stmts: [
      {
        loc,
        kind: "varDecl",
        localId: "%callbackBag.1",
        init: { loc, kind: "call", callee: `%class.readProperties:${cls}`, args: [ref("recv", obj(cls))], type: DYN },
      },
      { loc, kind: "varDecl", localId: "%callbackPresent.1", init: { loc, kind: "boolLit", value: true, type: BOOL } },
      { loc, kind: "varDecl", localId: "%callback.1", init: { loc, kind: "unitLit", unit: "undefined", type: DYN } },
    ],
    result: {
      loc,
      kind: "ternary",
      cond: { loc, kind: "libCall", fn: "dyn.sameValue", args: [ref("%callback.1", DYN), { loc, kind: "unitLit", unit: "undefined", type: DYN }], type: BOOL },
      then: num(1),
      else_: num(2),
      type: F64,
    },
    type: F64,
  });

  const m = mod([fooCls, barCls], [fn("main", [], []), fooMethodsIntact, barMethodsIntact]);
  const exposed = dynamicallyExposedClasses(m);
  expect(exposed.intactUnexposedRoots?.has("Foo")).toBe(true);
  expect(exposed.intactUnexposedFormARoots?.has("Foo")).toBe(false);
  expect(exposed.intactUnexposedRoots?.has("Bar")).toBe(true);
  expect(exposed.intactUnexposedFormARoots?.has("Bar")).toBe(true);

  expect(matchUnexposedCallbackSeq(makeFormA("Foo"), exposed)).toBeNull();
  expect(matchUnexposedCallbackSeq(makeFormB("Foo"), exposed)).not.toBeNull();
  expect(matchUnexposedCallbackSeq(makeFormA("Bar"), exposed)).not.toBeNull();
  expect(matchUnexposedCallbackSeq(makeFormB("Bar"), exposed)).not.toBeNull();
});

test("fresh plain dynObjLit receivers in %dyn.class.computed.* and delegated %dyn.class.keys.* produce zero dynamic stores while mixed callers stay conservative", () => {
  const baseCls: IrClassDef = {
    loc,
    name: "Base",
    fields: [{ name: "n", type: F64 }],
  };
  const subCls: IrClassDef = {
    loc,
    name: "Sub",
    base: "Base",
    fields: [
      { name: "n", type: F64 },
      { name: "m", type: F64 },
    ],
  };
  const baseKeys: IrFunction = fn(
    "%dyn.class.keys.base0",
    [
      { id: "p.0", type: DYN },
      { id: "p.name", type: STRING },
      { id: "p.1", type: DYN },
      { id: "p.receiver", type: obj("Base") },
    ],
    [
      {
        loc,
        kind: "fieldSet",
        obj: ref("p.receiver", obj("Base")),
        className: "Base",
        field: "n",
        value: { loc, kind: "dynCheck", value: ref("p.1", DYN), type: F64 },
      },
      libCall("dyn.bagSet", [
        ref("p.0", DYN),
        ref("p.name", STRING),
        ref("p.1", DYN),
        { loc, kind: "dynFrom", value: ref("p.receiver", obj("Base")), type: DYN },
      ]),
    ],
  );
  const subKeys: IrFunction = fn(
    "%dyn.class.keys.sub0",
    [
      { id: "p.0", type: DYN },
      { id: "p.name", type: STRING },
      { id: "p.1", type: DYN },
      { id: "p.receiver", type: obj("Sub") },
    ],
    [
      {
        loc,
        kind: "fieldSet",
        obj: ref("p.receiver", obj("Sub")),
        className: "Sub",
        field: "m",
        value: { loc, kind: "dynCheck", value: ref("p.1", DYN), type: F64 },
      },
      stmt({
        loc,
        kind: "call",
        callee: "%dyn.class.keys.base0",
        args: [
          ref("p.0", DYN),
          ref("p.name", STRING),
          ref("p.1", DYN),
          { loc, kind: "upcast", value: ref("p.receiver", obj("Sub")), type: obj("Base") },
        ],
        type: VOID,
      }),
    ],
  );
  const computedSet: IrFunction = fn(
    "%dyn.class.computed.set0",
    [
      { id: "p.0", type: DYN },
      { id: "p.key", type: STRING },
      { id: "p.1", type: DYN },
    ],
    [
      {
        loc,
        kind: "if",
        cond: {
          loc,
          kind: "libCall",
          fn: "dyn.typedRefIs",
          args: [ref("p.0", DYN), { loc, kind: "strLit", value: "object:Base", type: STRING }],
          type: BOOL,
        },
        then: [
          stmt({
            loc,
            kind: "call",
            callee: "%dyn.class.keys.base0",
            args: [
              ref("p.0", DYN),
              ref("p.key", STRING),
              ref("p.1", DYN),
              { loc, kind: "dynCheck", value: ref("p.0", DYN), type: obj("Base") },
            ],
            type: VOID,
          }),
          { loc, kind: "return", value: null },
        ],
        else_: null,
      },
      {
        loc,
        kind: "switch",
        disc: {
          loc,
          kind: "libCall",
          fn: "dyn.classCase",
          args: [ref("p.0", DYN), { loc, kind: "strLit", value: "1 object:Sub", type: STRING }],
          type: F64,
        },
        cases: [
          {
            test: num(1),
            body: [
              stmt({
                loc,
                kind: "call",
                callee: "%dyn.class.keys.sub0",
                args: [
                  ref("p.0", DYN),
                  ref("p.key", STRING),
                  ref("p.1", DYN),
                  { loc, kind: "dynCheck", value: ref("p.0", DYN), type: obj("Sub") },
                ],
                type: VOID,
              }),
              { loc, kind: "break" },
            ],
          },
        ],
      },
      libCall("dyn.keySet", [ref("p.0", DYN), ref("p.key", STRING), ref("p.1", DYN)]),
    ],
  );
  const buildMap: IrFunction = {
    ...fn(
      "buildMap",
      [
        { id: "k", type: STRING },
        { id: "v", type: DYN },
      ],
      [
        { loc, kind: "varDecl", localId: "out", init: { loc, kind: "dynObjLit", fields: [], type: DYN } },
        { loc, kind: "varDecl", localId: "%setReceiver.0", init: ref("out", DYN) },
        stmt({
          loc,
          kind: "call",
          callee: "%dyn.class.computed.set0",
          args: [ref("%setReceiver.0", DYN), ref("k", STRING), ref("v", DYN)],
          type: VOID,
        }),
        stmt({
          loc,
          kind: "dynFrom",
          value: { loc, kind: "new", className: "Base", args: [], type: obj("Base") },
          type: DYN,
        }),
      ],
    ),
    locals: [
      { id: "k", name: "k", type: STRING, mutable: false },
      { id: "v", name: "v", type: DYN, mutable: false },
      { id: "out", name: "out", type: DYN, mutable: false },
      { id: "%setReceiver.0", name: "%setReceiver", type: DYN, mutable: false },
    ],
  };

  // Every caller of `%dyn.class.computed.set0` passes a fresh plain `dynObjLit`.
  const freshMod = mod([baseCls, subCls], [buildMap, computedSet, baseKeys, subKeys]);
  const freshStores = dynamicFieldStores(freshMod);
  expect(freshStores.all).toBe(false);
  expect(freshStores.sites).toHaveLength(0);
  const freshExposed = dynamicallyExposedClasses(freshMod);
  expect(freshExposed.classes.has("Base")).toBe(true);
  expect(freshExposed.classes.has("Sub")).toBe(true);
  expect(freshExposed.plainReceiverHelpers?.has("%dyn.class.computed.set0")).toBe(true);
  expect(freshExposed.deadDispatchHelpers?.has("%dyn.class.keys.base0")).toBe(true);
  expect(freshExposed.deadDispatchHelpers?.has("%dyn.class.keys.sub0")).toBe(true);
  const classMap = new Map([baseCls, subCls].map((c) => [c.name, c]));
  expect(isReachableDispatchHelper(baseKeys, classMap, freshExposed)).toBe(false);
  expect(isReachableDispatchHelper(subKeys, classMap, freshExposed)).toBe(false);
  const freshSlots = new Int32Slots(classMap);
  expect(dynamicStoreWrites(freshMod, freshSlots, freshStores, undefined, freshExposed)).toHaveLength(0);

  // Adding a second caller passing an arbitrary DYN receiver keeps `%dyn.class.computed.set0`
  // and `%dyn.class.keys.*` active and conservative.
  const dynCaller = fn(
    "writeAny",
    [
      { id: "obj", type: DYN },
      { id: "k", type: STRING },
      { id: "v", type: DYN },
    ],
    [
      stmt({
        loc,
        kind: "call",
        callee: "%dyn.class.computed.set0",
        args: [ref("obj", DYN), ref("k", STRING), ref("v", DYN)],
        type: VOID,
      }),
    ],
  );
  const mixedMod = mod([baseCls, subCls], [buildMap, dynCaller, computedSet, baseKeys, subKeys]);
  const mixedStores = dynamicFieldStores(mixedMod);
  expect(mixedStores.all).toBe(true);
  const mixedExposed = dynamicallyExposedClasses(mixedMod);
  expect(mixedExposed.plainReceiverHelpers?.has("%dyn.class.computed.set0")).toBe(false);
  expect(mixedExposed.deadDispatchHelpers?.has("%dyn.class.keys.base0")).toBe(false);
  expect(mixedExposed.deadDispatchHelpers?.has("%dyn.class.keys.sub0")).toBe(false);
  const mixedSlots = new Int32Slots(classMap);
  expect(dynamicStoreWrites(mixedMod, mixedSlots, mixedStores, undefined, mixedExposed).length).toBeGreaterThan(0);

  // classCaseSwitchClasses parses multi-class case tables and fails closed on unknown keys.
  const swStmt: IrStmt = {
    loc,
    kind: "switch",
    disc: {
      loc,
      kind: "libCall",
      fn: "dyn.classCase",
      args: [ref("p.0", DYN), { loc, kind: "strLit", value: "1 object:Base\n1 object:Sub\n2 object:UnknownRuntime", type: STRING }],
      type: F64,
    },
    cases: [],
  };
  const parsedCases = classCaseSwitchClasses(swStmt, classMap);
  expect(parsedCases?.get(1)).toEqual(["Base", "Sub"]);
  expect(parsedCases?.get(2)).toBeNull();
});

test("logical-wrapped primitive fs.readlinkSyncStr (1-arg and 2-arg) produces zero dynamic stores", () => {
  const dstRef = ref("dst", STRING);
  const srcRef = ref("src", STRING);
  const dynStr = (e: IrExpr): IrExpr => ({ loc, kind: "dynFrom", value: e, type: DYN });
  const dynUndef: IrExpr = {
    loc,
    kind: "dynFrom",
    value: { loc, kind: "unitLit", unit: "undefined", type: { kind: "undefinedT" } },
    type: DYN,
  };
  const utf8Opt = dynStr({ loc, kind: "strLit", value: "utf8", type: STRING });
  const logicalOpt: IrExpr = {
    loc,
    kind: "logical",
    op: "||",
    left: dynUndef,
    right: utf8Opt,
    type: DYN,
  };
  const m = mod(
    [],
    [
      fn(
        "destAlreadyHoldsCasEntry",
        [
          { id: "src", type: STRING },
          { id: "dst", type: STRING },
        ],
        [
          libCall("fs.readlinkSyncStr", [dynStr(dstRef), utf8Opt]),
          libCall("fs.readlinkSyncStr", [dynStr(srcRef), utf8Opt]),
          libCall("fs.readlinkSyncStr", [dynStr(srcRef), dynUndef]),
          libCall("fs.readlinkSyncStr", [dynStr(srcRef), logicalOpt]),
        ],
      ),
    ],
  );
  const stores = dynamicFieldStores(m);
  expect(stores.all).toBe(false);
  expect(stores.sites).toHaveLength(0);
});

test("nullable string | undefined path in fs.readlinkSyncStr produces zero dynamic stores", () => {
  const maybeStr: IrType = { kind: "union", unionId: "u.strUndef" };
  const dynMaybe: IrExpr = {
    loc,
    kind: "dynFrom",
    value: ref("src", maybeStr),
    type: DYN,
  };
  const utf8Opt: IrExpr = {
    loc,
    kind: "dynFrom",
    value: { loc, kind: "strLit", value: "utf8", type: STRING },
    type: DYN,
  };
  const m = mod(
    [],
    [fn("destAlreadyHoldsCasEntry", [{ id: "src", type: maybeStr }], [
      libCall("fs.readlinkSyncStr", [dynMaybe, utf8Opt]),
    ])],
  );
  m.unions = [{ id: "u.strUndef", arms: [STRING, { kind: "undefinedT" }] }];
  const stores = dynamicFieldStores(m);
  expect(stores.all).toBe(false);
  expect(stores.sites).toHaveLength(0);
});

test("fetch.start, fetch.responseArrayBuffer, and abort.controllerSignal with dynamic handles produce zero dynamic stores", () => {
  const m = mod(
    [],
    [
      fn(
        "performCasFetch",
        [
          { id: "target", type: STRING },
          { id: "init", type: DYN },
          { id: "res", type: DYN },
          { id: "ctrl", type: DYN },
        ],
        [
          libCall("fetch.start", [ref("target", STRING), ref("init", DYN)]),
          libCall("fetch.responseArrayBuffer", [ref("res", DYN)]),
          libCall("abort.controllerSignal", [ref("ctrl", DYN)]),
        ],
      ),
    ],
  );
  const stores = dynamicFieldStores(m);
  expect(stores.all).toBe(false);
  expect(stores.sites).toHaveLength(0);
});

test("url.fileURLToPathOptions and zlib.syncOpts with nullish options produce zero dynamic stores, while arbitrary options remain conservative", () => {
  const dynUndef: IrExpr = { loc, kind: "libCall", fn: "dyn.undef", args: [], type: DYN };
  const bytesT: IrType = { kind: "bytes", elem: "u8" };
  const cleanMod = mod(
    [],
    [
      fn(
        "cleanHelpers",
        [
          { id: "urlVal", type: DYN },
          { id: "buf", type: bytesT },
        ],
        [
          libCall("url.fileURLToPathOptions", [ref("urlVal", DYN), dynUndef]),
          libCall("url.fileURLToPathChecked", [ref("urlVal", DYN)]),
          libCall("zlib.syncOpts", [num(11), ref("buf", bytesT), dynUndef]),
          libCall("zlib.streamNew", [num(3), dynUndef]),
        ],
      ),
    ],
  );
  const cleanStores = dynamicFieldStores(cleanMod);
  expect(cleanStores.all).toBe(false);
  expect(cleanStores.sites).toHaveLength(0);

  const dynOptsMod = mod(
    [],
    [
      fn(
        "dynZlibOpts",
        [
          { id: "buf", type: bytesT },
          { id: "opts", type: DYN },
        ],
        [libCall("zlib.syncOpts", [num(5), ref("buf", bytesT), ref("opts", DYN)])],
      ),
    ],
  );
  expect(dynamicFieldStores(dynOptsMod).all).toBe(true);

  const dynUrlOptsMod = mod(
    [],
    [
      fn(
        "dynUrlOpts",
        [
          { id: "urlVal", type: DYN },
          { id: "opts", type: DYN },
        ],
        [libCall("url.fileURLToPathOptions", [ref("urlVal", DYN), ref("opts", DYN)])],
      ),
    ],
  );
  expect(dynamicFieldStores(dynUrlOptsMod).all).toBe(true);
});
