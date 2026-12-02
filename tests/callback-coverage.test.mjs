import assert from 'node:assert/strict';
import test from 'node:test';
import { analyze, proved } from './helpers/analysis.mjs';

const ts = (name, args, predicate, body) =>
  `/** @contract\n * ensure ${predicate}\n */\nfunction ${name}(${args}) { ${body} }\n`;
const py = (name, args, predicate, body, returns) =>
  `def ${name}(${args})${returns ? ' -> ' + returns : ''}:\n    """\n    @contract\n    ensure ${predicate}\n    """\n    ${body}\n`;

for (const ext of ['ts', 'py']) {
  test(ext + ' collection callbacks preserve iteration order, short circuiting and length', async () => {
    const source =
      ext === 'ts'
        ? 'declare function foreign(x: number): number;\n' +
          ts('projection', 'xs: number[]', 'result === xs.length', 'return xs.map(x => x + 1).length;') +
          ts('records', 'xs: number[]', 'result === xs.length', 'return xs.map(x => ({v:[x]})).length;') +
          ts(
            'always',
            'xs: number[]',
            'result === true',
            'return xs.every(() => true) && !xs.some(() => false);',
          ) +
          ts('drop', 'xs: number[]', 'result === 0', 'return xs.filter(() => false).length;') +
          ts('destructure', '', 'result === "cd"', "return [['a','b'],['c','d']].map(([k,v]) => k+v)[1];") +
          ts('missing', '', 'result === 3', 'return [[1],[]].map(([x]) => x ?? 3)[1];') +
          ts('wrong', '', 'result === 4', 'return [1,2].map((x,i) => x+i)[1];') +
          ts('partial', 'xs: number[]', 'result === xs.length', 'return xs.map(x => foreign(x)).length;') +
          ts('empty', '', 'result === 0', 'return ([] as number[]).map(x => foreign(x)).length;') +
          ts('some', '', 'result === true', 'return [1, 2].some(x => x === 1 || foreign(x));') +
          ts('every', '', 'result === false', 'return [1, 2].every(x => x !== 1 && foreign(x));') +
          ts('find', '', 'result === 3', 'return [1, 3, 4].find(x => x === 3 || (x === 4 && foreign(x)));') +
          ts('flat', '', 'result === 4', 'return [0, 2].flatMap(x => x ? [x, x + 2] : [])[1];') +
          ts('index', '', 'result === 21', 'return [10, 20].map((x, i) => {return x + i;})[1];') +
          ts(
            'visit',
            '',
            'result === 0',
            'let n = 0; function add(x: number) {n = n + x;} [1,-1].forEach(add); return n;',
          ) +
          ts('nested', '', 'result === 5', 'return [2].flatMap(x => [3].map(y => x+y))[0];')
        : py('projection', 'xs: list[int]', 'result == len(xs)', 'return len([x + 1 for x in xs])') +
          py('records', 'xs: list[int]', 'result == len(xs)', "return len([{'v':[x]} for x in xs])") +
          py(
            'always',
            'xs: list[int]',
            'result == True',
            'return all(True for x in xs) and not any(False for x in xs)',
          ) +
          py('drop', 'xs: list[int]', 'result == 0', 'return len([foreign(x) for x in xs if False])') +
          py('destructure', '', 'result == "cd"', "return [k+v for k,v in [('a','b'),('c','d')]][1]") +
          py(
            'missing',
            '',
            'result == 3',
            'try:\n        return [0 for a,b in [(1,)]]\n    except ValueError:\n        return 3',
          ) +
          py('wrong', '', 'result == 4', 'return [x+i for i,x in enumerate([1,2])][1]') +
          py('partial', 'xs: list[int]', 'result == len(xs)', 'return len([foreign(x) for x in xs])') +
          py('empty', '', 'result == 0', 'return len([foreign(x) for x in []])') +
          py('some', '', 'result == True', 'return any(x == 1 or foreign(x) for x in [1, 2])') +
          py('every', '', 'result == False', 'return all(x != 1 and foreign(x) for x in [1, 2])') +
          py(
            'find',
            '',
            'result == 3',
            'return next((x for x in [1, 3, 4] if x == 3 or (x == 4 and foreign(x))), None)',
          ) +
          py('flat', '', 'result == 4', 'return [y for x in [0, 2] if x for y in [x, x + 2]][1]') +
          py('index', '', 'result == 21', 'return [x + 1 for x in [10, 20]][1]') +
          py('visit', '', 'result == 0', 'n = 0\n    for x in [1, -1]:\n        n = n + x\n    return n') +
          py('nested', '', 'result == 5', 'return [x + y for x in [2] for y in [3]][0]');
    const of = await analyze(source, 'callbacks.' + ext);
    for (const name of [
      'projection',
      'records',
      'always',
      'drop',
      'destructure',
      'missing',
      'empty',
      'some',
      'every',
      'find',
      'flat',
      'index',
      'visit',
      'nested',
    ]) {
      const rows = of(name);
      assert.ok(rows.length, name);
      proved(rows);
    }
    assert.ok(
      of('partial').some(
        (row) =>
          row.policy_result === 'unknown' &&
          row.coverage_gaps.some((gap) => gap.includes('nonempty sequence')),
      ),
      'nonempty callback effect must remain visible',
    );
    assert.ok(
      of('partial').some((row) => row.coverage_trace?.some((frame) => frame.symbol.endsWith('foreign'))),
    );
    assert.equal(of('wrong').find((row) => row.policy_result === 'violated')?.counterexample?.result, 3);
    assert.ok(
      of('partial').some((row) => row.policy_result === 'satisfied'),
      'empty input can complete',
    );
  });
}

test('Python generator consumers preserve the exception at the first failing item', async () => {
  const of = await analyze(
    'def stop(n: int):\n    raise StopIteration()\n' +
      py(
        'setStops',
        '',
        'result == 7',
        'try:\n        return len(set([] if n == 1 else foreign(n) for n in [1,2]))\n    except TypeError:\n        return 7',
      ) +
      py(
        'dictStops',
        '',
        'result == 7',
        "try:\n        return len(dict(('bad',) if n == 1 else foreign(n) for n in [1,2]))\n    except ValueError:\n        return 7",
      ) +
      py(
        'noDefault',
        '',
        'result == 9',
        'try:\n        return next(n for n in [] if foreign(n))\n    except StopIteration:\n        return 9',
      ) +
      py('givenDefault', '', 'result == 9', 'return next((n for n in [1,2] if n == 3),9)') +
      py('mapExhaustion', '', 'result == 0', 'return len(list(map(stop,[1,2])))') +
      py(
        'generatorException',
        '',
        'result == 8',
        'try:\n        return any(next(x for x in []) for n in [1])\n    except RuntimeError:\n        return 8',
      ),
    'order.py',
  );
  for (const name of [
    'setStops',
    'dictStops',
    'noDefault',
    'givenDefault',
    'mapExhaustion',
    'generatorException',
  ])
    proved(of(name));
});

for (const ext of ['ts', 'py']) {
  test(ext + ' unbounded map imports a verified pure return certificate', async () => {
    const source =
      ext === 'ts'
        ? ts('tag', 'x: string', 'result === x + "!"', 'return x + "!";') +
          ts(
            'labels',
            'xs: string[]',
            'result === xs.length',
            'return xs.map(x => ({label:tag(x)})).length;',
          ) +
          ts('mutant', 'xs: string[]', 'result === 7', 'return xs.map(tag).length;') +
          ts('canThrow', 'x: string', 'result === x', 'if (!x) throw new Error(); return x;') +
          ts('checked', 'xs: string[]', 'result === xs.length', 'return xs.map(canThrow).length;')
        : py('tag', 'x: str', 'result == x + "!"', 'return x + "!"', 'str') +
          py('labels', 'xs: list[str]', 'result == len(xs)', "return len([{'label':tag(x)} for x in xs])") +
          py('mutant', 'xs: list[str]', 'result == 7', 'return len(list(map(tag,xs)))') +
          py(
            'canThrow',
            'x: str',
            'result == x',
            'if not x:\n        raise ValueError()\n    return x',
            'str',
          ) +
          py('checked', 'xs: list[str]', 'result == len(xs)', 'return len(list(map(canThrow,xs)))');
    const of = await analyze(source, 'summary.' + ext);
    proved(of('tag'));
    proved(of('labels'));
    const certificate = of('tag').map((row) => row.claim_id);
    assert.ok(of('labels').every((row) => row.dependencies.some((id) => certificate.includes(id))));
    assert.ok(
      of('mutant').some((row) => row.policy_result === 'violated' && row.counterexample.result !== 7),
    );
    assert.ok(
      of('checked').some((row) => row.coverage_trace?.some((frame) => frame.symbol.endsWith('::canThrow'))),
    );
  });
}

for (const ext of ['ts', 'py']) {
  test(ext + ' repeated string-key lookup preserves keys, values and custom access paths', async () => {
    const source =
      ext === 'ts'
        ? ts(
            'stable',
            'table: Record<string,string>, a: string, b: string',
            'result === true',
            'if (a !== b) return true; return table[a] === table[b];',
          ) +
          ts('wrongLookup', 'table: Record<string,string>', 'result === true', "return table['k'] !== 'hit';")
        : py(
            'stable',
            'table: dict[str,str], a: str, b: str',
            'result == True',
            'if a != b:\n        return True\n    return table.get(a) == table.get(b)',
          ) + py('wrongLookup', 'table: dict[str,str]', 'result == True', "return table.get('k') != 'hit'");
    const of = await analyze(source, 'keys.' + ext);
    assert.ok(of('stable').some((r) => r.policy_result === 'satisfied'));
    assert.ok(of('stable').some((r) => r.coverage_gaps.some((g) => g.includes('custom mapping protocol'))));
    assert.ok(!of('stable').some((r) => r.policy_result === 'violated'));
    assert.equal(
      of('wrongLookup').find((r) => r.policy_result === 'violated')?.counterexample.inputs.table.k,
      'hit',
    );
  });
}

for (const ext of ['ts', 'py']) {
  test(
    ext + ' a single ordinary record and its dictionary value reproduce a callback counterexample',
    async () => {
      const source =
        ext === 'ts'
          ? 'function audited(name:string, table:Record<string,string>){const recorded=table[name];return recorded==="yes";}\n' +
            ts(
              'audit',
              'xs:{name:string}[], table:Record<string,string>',
              'result === false',
              'if(xs.length!==1) return false; const flags=xs.map(r=>audited(r.name,table)); return flags[0]===true;',
            )
          : 'from dataclasses import dataclass\n@dataclass\nclass Row:\n    name:str\n' +
            'def audited(name:str, table:dict[str,str])->bool:\n    recorded=table.get(name)\n    return recorded=="yes"\n' +
            py(
              'audit',
              'xs:list[Row], table:dict[str,str]',
              'result == False',
              'if len(xs)!=1:\n        return False\n    flags=[audited(r.name,table) for r in xs]\n    return flags[0]',
            );
      const of = await analyze(source, 'single.' + ext);
      const rows = of('audit');
      const counter = rows.find((r) => r.policy_result === 'violated')?.counterexample;
      assert.ok(counter, JSON.stringify(rows.map((r) => r.coverage_gaps)));
      assert.equal(counter.inputs.xs.length, 1);
      assert.equal(counter.inputs.table[counter.inputs.xs[0].name], 'yes');
      assert.ok(rows.some((r) => r.coverage_gaps.some((g) => g.includes('custom record layout'))));
      assert.ok(rows.some((r) => r.coverage_gaps.some((g) => g.includes('custom mapping protocol'))));
    },
  );
}

for (const ext of ['ts', 'py']) {
  test(ext + ' local append updates aliases and empty or singleton sorts skip comparisons', async () => {
    const source =
      ext === 'ts'
        ? ts(
            'append',
            '',
            'result === 3',
            "const x=['a'].map(v=>v); const y=x; y.push(...['b','c']); return x.length;",
          ) +
          ts('mutant', '', 'result === 2', "const x=['a']; const y=x; y.push('b','c'); return x.length;") +
          ts('single', '', 'result === 7', 'const x=[7]; x.sort((a,b) => opaque(a,b)); return x[0];') +
          ts('live', '', 'result === 2', "const x=['a']; for(const v of x){x.push('b');} return x.length;")
        : py(
            'append',
            '',
            'result == 3',
            "x=[v for v in ['a']]\n    y=x\n    y.extend(['b','c'])\n    return len(x)",
          ) +
          py(
            'mutant',
            '',
            'result == 2',
            "x=['a']\n    y=x\n    y.append('b')\n    y.append('c')\n    return len(x)",
          ) +
          py('single', '', 'result == 7', 'x=[7]\n    x.sort()\n    return x[0]') +
          py('live', '', 'result == 2', "x=['a']\n    for v in x:\n        x.append('b')\n    return len(x)");
    const of = await analyze(source, 'mutate.' + ext);
    proved(of('append'));
    proved(of('single'));
    assert.equal(of('mutant').find((r) => r.policy_result === 'violated')?.counterexample.result, 3);
    assert.ok(of('live').some((r) => r.coverage_gaps.some((g) => g.includes('active iterator'))));
  });
}

for (const ext of ['ts', 'py']) {
  test(
    ext + ' keeps one exclusion certificate before expanding an impossible call-result branch',
    async () => {
      const source =
        ext === 'ts'
          ? ts('alwaysTrue', '', 'result === true', 'return true;') +
            ts(
              'choose',
              'x: boolean',
              'result === 7',
              'if (alwaysTrue()) return 7; if (x) return unknownLeft(); return unknownRight();',
            )
          : py('alwaysTrue', '', 'result == True', 'return True', 'bool') +
            py(
              'choose',
              'x:bool',
              'result == 7',
              'if alwaysTrue():\n        return 7\n    if x:\n        return unknownLeft()\n    return unknownRight()',
            );
      const of = await analyze(source, 'exclude.' + ext);
      const rows = of('choose');
      proved(rows);
      const excluded = rows.filter(
        (row) => row.stop_reason === 'unreachable exit under verified call guarantees',
      );
      assert.equal(excluded.length, 1);
      assert.ok(excluded[0].dependencies.includes(of('alwaysTrue')[0].claim_id));
      assert.ok(rows.some((row) => row.stop_reason === 'unsat' && !row.dependencies.length));
      const changed = await analyze(
        source.replace(
          ext === 'ts' ? 'return true;' : 'return True',
          ext === 'ts' ? 'return false;' : 'return False',
        ),
        'exclude.' + ext,
      );
      assert.ok(changed('choose').some((row) => row.policy_result === 'unknown'));
    },
  );
}

for (const ext of ['ts', 'py']) {
  test(
    ext + ' a declaration followed by a complete branch assignment establishes its return value',
    async () => {
      const source =
        ext === 'ts'
          ? ts(
              'choice',
              'yes:boolean',
              'result === (yes ? "a" : "b")',
              'let value: string; if (yes) value="a"; else value="b"; return value;',
            )
          : py(
              'choice',
              'yes:bool',
              'result == ("a" if yes else "b")',
              'value:str\n    if yes:\n        value="a"\n    else:\n        value="b"\n    return value',
            );
      proved((await analyze(source, 'decl.' + ext))('choice'));
    },
  );
}

for (const ext of ['ts', 'py']) {
  test(ext + ' an independent return in a cheap excluded branch needs no external certificate', async () => {
    const source =
      ext === 'ts'
        ? ts('yes', '', 'result === true', 'return true;') +
          ts('fixed', '', 'result === 7', 'if (yes()) return 7; return 7;')
        : py('yes', '', 'result == True', 'return True', 'bool') +
          py('fixed', '', 'result == 7', 'if yes():\n        return 7\n    return 7');
    const of = await analyze(source, 'independent.' + ext);
    proved(of('fixed'));
    assert.ok(of('fixed').every((r) => !r.dependencies.length));
  });
}

for (const ext of ['ts','py']) {
  test(ext+' a concrete table specializes all three audit outcomes',async () => {
    const source=ext==='ts' ?
      'function status(k:string,digest:string,c:{audits:Record<string,string>}) {const r=c.audits[k]; if (r===undefined) return "unaudited"; return r===digest?"approved":"stale";}\n' +
      ts('decide','','result === "approved/stale/unaudited"','const c={audits:{a:"h",b:"old"}}; return [status("a","h",c),status("b","h",c),status("c","h",c)].join("/");') :
      'def status(k:str,digest:str,table:dict[str,str])->str:\n    recorded=table.get(k)\n    if recorded is None:\n        return "unaudited"\n    return "approved" if recorded == digest else "stale"\n' +
      py('decide','','result == "approved/stale/unaudited"','table={"a":"h","b":"old"}\n    return "/".join([status("a","h",table),status("b","h",table),status("c","h",table)])');
    proved((await analyze(source,'audit.'+ext))('decide'));
    const bad=await analyze(source.replace('approved/stale/unaudited','approved/approved/unaudited'),'audit.'+ext);
    assert.equal(bad('decide').find(r=>r.policy_result==='violated')?.counterexample.result,'approved/stale/unaudited');
  });
}

for (const ext of ['ts', 'py']) {
  test(ext + ' a singleton dependency propagates a child grade and reports the wrong grade with its ID', async () => {
    const source = ext === 'ts'
      ? ts('grade', 'dependencies:string[]', 'result === "unmet" || result === "unknown"', `
          if (dependencies.length !== 1) return "unknown";
          const grades = new Map([["upstream","unmet"]]);
          let effective = "satisfied";
          for (const id of new Set(dependencies)) {
            if (grades.has(id)) effective = grades.get(id);
            else effective = "unknown";
          }
          return effective;`)
      : py('grade', 'dependencies:list[str]', 'result == "unmet" or result == "unknown"',
          'if len(dependencies) != 1:\n        return "unknown"\n    grades = {"upstream":"unmet"}\n    effective = "satisfied"\n    for id in set(dependencies):\n        if id in grades:\n            effective = grades[id]\n        else:\n            effective = "unknown"\n    return effective');
    const rows = (await analyze(source, 'grades.' + ext))('grade');
    assert.ok(rows.some(r => r.policy_result === 'satisfied' && r.source_map.some(l => l.line >= 8)));
    assert.ok(rows.every(r => r.policy_result === 'satisfied' || r.coverage_gaps.some(g => g.includes('custom') || g.includes('scalar'))),
      JSON.stringify(rows.map(r=>[r.policy_result,r.coverage_gaps])));
    assert.ok(rows.some(r => r.coverage_gaps.some(g => g.includes('custom sequence iterator'))));
    const mutant = source.replace(ext === 'ts' ? 'effective = grades.get(id)' : 'effective = grades[id]', 'effective = "satisfied"');
    const broken = (await analyze(mutant, 'grades.' + ext))('grade');
    const witness = broken.find(r => r.policy_result === 'violated')?.counterexample;
    assert.deepEqual(witness?.inputs.dependencies, ['upstream']);
    assert.equal(witness.result, 'satisfied');
  });
}

for (const ext of ['ts','py']) {
  test(ext+' some/every share the same records and index when checking the final raise', async () => {
    const source = ext === 'ts'
      ? 'type Row={kind:string};\n' + ts('agrees', 'body:Row[]', 'result === true', `
          const rejects = body.some(s => s.kind !== "pass") &&
            body.every((s,i) => s.kind === "pass" || (i === body.length - 1 && s.kind === "raise"));
          if (body.length === 2 && body[0]?.kind === "pass" && body[1]?.kind === "raise") return rejects;
          return true;`)
      : 'from dataclasses import dataclass\n@dataclass\nclass Row:\n    kind:str\n' +
        py('agrees', 'body:list[Row]', 'result == True', `rejects = any(s.kind != "pass" for s in body) and all(s.kind == "pass" or (i == len(body)-1 and s.kind == "raise") for i,s in enumerate(body))
    if len(body) == 2 and body[0].kind == "pass" and body[1].kind == "raise":
        return rejects
    return True`);
    const get = async source => (await analyze(source,'quantifier.'+ext))('agrees');
    const rows = await get(source);
    assert.ok(rows.some(r=>r.policy_result==='satisfied'));
    assert.ok(rows.every(r=>r.policy_result==='satisfied' || r.policy_result==='unknown' &&
      r.coverage_gaps.every(g=>/getter|proxy|custom|longer record/.test(g))),
      JSON.stringify(rows.map(r=>[r.policy_result,r.coverage_gaps,r.counterexample])));
    assert.ok(rows.some(r=>r.coverage_gaps.some(g=>g.includes('longer record'))));
    const mutant = source.replace(ext==='ts' ? 's.kind === "raise"' : 's.kind == "raise"',
      ext==='ts' ? 's.kind === "break"' : 's.kind == "break"');
    const witness = (await get(mutant)).find(r=>r.policy_result==='violated')?.counterexample;
    assert.deepEqual(witness?.inputs.body,[{kind:'pass'},{kind:'raise'}]);
    assert.equal(witness.result,false);
  });
}

for (const ext of ['ts','py']) {
  test(ext+' a singleton postcondition reuses a visited element and its length guard', async () => {
    const source = ext === 'ts'
      ? 'type Row={kind:string};\n' + ts('checked', 'body:Row[]',
          'body.length !== 1 || result === (body[0]?.kind === "raise")',
          'return body.some(s=>s.kind !== "pass") && body.every((s,i)=>s.kind === "pass" || (i===body.length-1 && s.kind === "raise"));')
      : 'from dataclasses import dataclass\n@dataclass\nclass Row:\n    kind:str\n' +
        py('checked', 'body:list[Row]', 'len(body) != 1 or result == (body[0].kind == "raise")',
          'return any(s.kind != "pass" for s in body) and all(s.kind == "pass" or (i == len(body)-1 and s.kind == "raise") for i,s in enumerate(body))');
    const get = async s => (await analyze(s,'checked.'+ext))('checked');
    const rows=await get(source);
    assert.ok(rows.some(r=>r.policy_result==='satisfied' && r.path_condition.includes('_length 1)')));
    assert.ok(rows.every(r=>r.policy_result==='satisfied' || r.policy_result==='unknown' &&
      r.coverage_gaps.every(g=>/getter|proxy|custom|longer record/.test(g))));
    const bad = await get(source.replace(ext==='ts'?'s.kind === "raise"':'s.kind == "raise"',
      ext==='ts'?'s.kind === "break"':'s.kind == "break"'));
    assert.ok(bad.some(r=>r.counterexample?.inputs.body[0]?.kind==='raise' && r.counterexample.result===false));
  });
}
