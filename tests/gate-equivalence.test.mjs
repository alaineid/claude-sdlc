import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,rmSync,symlinkSync,existsSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {gateAliases} from '../plugins/delivery/scripts/gate-equivalence.mjs'

const suite='/opt/homebrew/bin/python3.15 -m unittest discover -s cicd/ddr -p "test_*.py"'
const aliases=command=>gateAliases(command,process.cwd())
const overlaps=(a,b)=>aliases(a).some(key=>aliases(b).includes(key))

test('a buffered diagnostic rerun has the same suite identity, even with output redirected',()=>{
  assert.deepEqual(aliases(suite),aliases(suite.replace('discover','discover -b')+' > /tmp/diagnosis.txt 2>&1'))
  assert.equal(aliases(suite).length,1)
  assert.match(aliases(suite)[0],/^[a-f0-9]{64}$/)
  for(const alternate of [
    suite+' -q 2>&1 | tee -a /tmp/out',
    suite+' --verbose >"a b" 2>errors',
    suite+' --buffer >> "$LOG"',
    suite.replace(' -m',' -u -m').replace(' -s cicd/ddr -p "test_*.py"', " --pattern='test_*.py' --start-directory=cicd/ddr"),
    'time env PYTHONUNBUFFERED=1 '+suite,
    '/usr/bin/env timeout 600s '+suite+' 2>&1 | tail',
    suite.replace('cicd/ddr','./cicd/ddr/'),
    suite.replace('-s cicd/ddr','-scicd/ddr'),
    "bash -lc '"+suite+" -b | tail -20'",
    'echo checking && '+suite+'; echo done',
    'cd . && '+suite+' &>log',
  ])assert.ok(overlaps(suite,alternate),alternate)
  for(const focused of [
    suite.replace('test_*.py','test_compiled_*_package.py'),suite+' -k check_one',
    suite.replace('cicd/ddr','services'),suite.replace('3.15','3.14'),
    'PYTHONPATH=other '+suite,'python3 -m unittest tests.test_package',
    'echo '+suite,'grep -F "'+suite.split(' -p')[0]+'" log'
  ])assert.equal(overlaps(suite,focused),false,focused)
})

test('recognizes runner-specific output options without hiding changes to selections',()=>{
  for(const [full,reported,focused] of [
    ['python3 -m unittest discover','python3 -m unittest -b','python3 -m unittest package.module'],
    ['pytest tests','python -m pytest -q tests --junitxml=result.xml','pytest tests -k one'],
    ['python3 -m pytest api','python3 -m pytest --tb=short -vv api','python3 -m pytest api/unit'],
    ['npm --prefix web run test:ci','cd web && npm --silent run test:ci | tail','npm --prefix web run test:ci -- tests/spec.ts'],
    ['npm run test','npm -s test','npm run test -- --filter=testOne'],
    ['node --test','node --test --test-reporter spec','node --test --test-name-pattern=one'],
    ['dotnet test App.sln','dotnet test App.sln -v quiet --logger "trx;LogFileName=test.trx"','dotnet test App.sln --filter Thing'],
    ['mono xunit.console.exe App.dll','mono xunit.console.exe App.dll -nologo -xml report.xml','mono xunit.console.exe App.dll -class One'],
    ['python3 scripts/checks.py','command python3 scripts/checks.py >> out 2>&1','python3 scripts/checks.py -b']
  ]){
    assert.ok(overlaps(full,reported),reported)
    assert.equal(overlaps(full,focused),false,focused)
  }
})

test('aliases are scoped to real working directories, including prefixes and nested shell commands',t=>{
  const root=mkdtempSync(join(tmpdir(),'suite aliases '))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  mkdirSync(join(root,'web'))
  symlinkSync(join(root,'web'),join(root,'linked'))
  const expected=gateAliases('npm --prefix web run test',root)
  assert.deepEqual(gateAliases('npm test',root,join(root,'web')),expected)
  assert.deepEqual(gateAliases('cd linked && npm test > out',root),expected)
  assert.ok(gateAliases('cd web && sh -c "npm test | tee out"',root).includes(expected[0]))
  assert.notDeepEqual(gateAliases('npm test',root),expected)
  assert.notDeepEqual(gateAliases('npm --prefix other test',root),expected)
  assert.equal(overlaps('npm test','cd other && npm test'),false)
  assert.equal(overlaps('npm test','cd other; npm test'),false)
  assert.equal(overlaps('npm test','npm run test --prefix other --silent'),false)
  assert.equal(overlaps('npm test','npm run test -- --silent'),false)
  assert.deepEqual(gateAliases('npm run test --prefix=web --silent',root),expected)
  assert.deepEqual(gateAliases('npm test --prefix web 2>&1',root),expected)
  assert.deepEqual(gateAliases('cd linked && '+suite,root),gateAliases(suite,root,join(root,'web')))
})

test('the classifier does not execute input or interpret embedded commands as launches',t=>{
  const root=mkdtempSync(join(tmpdir(),'suite safety '))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const marker=join(root,'marker')
  for(const text of ['echo "pytest | tail"',"grep 'npm test && pytest' log",'echo ok # comment; pytest', 'echo $(pytest)', 'cat <<EOF\npytest\nEOF']){
    assert.equal(overlaps('pytest',text),false,text)
  }
  gateAliases('echo $(touch "'+marker+'")',root)
  assert.equal(existsSync(marker),false)
  const list=aliases('pytest -q; pytest --verbose > log; npm test')
  assert.deepEqual(new Set(list),new Set([...aliases('pytest'),...aliases('npm test')]))
  assert.equal(list.length,2)
})
