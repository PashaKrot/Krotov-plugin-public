import { test, expect } from 'bun:test'
import { join } from 'node:path'

test('the optional review worker accepts only its three fixed schemas and uses the configured backend', () => {
  const script = join(import.meta.dir, '../../scripts/codex-review.py')
  const result = Bun.spawnSync(['/usr/bin/python3','-I','-B','-c',`
import sys, runpy, types, json, asyncio
class Transport:
    def __init__(self): self.replies=[]; self.calls=[]
    async def __aenter__(self): return self
    async def __aexit__(self, *args): pass
    async def send(self, raw):
        data=json.loads(raw)
        if 'id' not in data: return
        name=data['method']
        opts=data['params']
        self.calls.append(name)
        result={}
        if name=='account/read': result={'account':{'type':'chatgpt'}}
        if name=='config/read': result={'config':{'mcp_servers':{'sample':{}}}}
        if name=='thread/start':
            assert opts['sandbox']=='read-only' and opts['ephemeral'] and opts['approvalPolicy']=='never'
            assert not opts['environments'] and not opts['dynamicTools']
            assert opts['config']['mcp_servers']['sample']['enabled']==False
            assert not opts['config']['features.shell_tool']
            result={'thread':{'id':'test','ephemeral':True},'sandbox':{'type':'readOnly'},'approvalPolicy':'never'}
        if name=='turn/start':
            assert 'verdict' in opts['outputSchema']['required']
            result={'turn':{'id':'check'}}
        self.replies.append(dict(id=data['id'],result=result))
        if name=='turn/start':
            self.replies.extend([
                dict(method='item/completed',params=dict(threadId='test',turnId='check',item=dict(type='agentMessage',text=json.dumps(dict(verdict='done'))))),
                dict(method='turn/completed',params=dict(threadId='test',turn=dict(id='check',status='completed')))])
    async def recv(self): return json.dumps(self.replies.pop(0))
fake=Transport()
def connect(path,*args,**kwargs):
    assert path=='/run/example/backend.sock'
    return fake
sys.modules['websockets']=types.SimpleNamespace(unix_connect=connect)
module=runpy.run_path(sys.argv[1])
def check(req):return asyncio.run(module['review'](req,'/run/example/backend.sock'))
for req in [dict(kind='command',prompt='test'),dict(kind='outcome',prompt='test',tools=True),dict(kind='outcome',prompt='')]:
    try: check(req)
    except ValueError: continue
    raise AssertionError('unexpected review request accepted')
assert not fake.calls
assert set(module['SCHEMAS'])=={'learning','outcome','side'}
assert check(dict(kind='outcome',prompt='test'))=={'verdict':'done'}
assert fake.calls==['initialize','account/read','config/read','thread/start','turn/start']
`,script])
  expect(result.stderr.toString()).toBe('')
  expect(result.exitCode).toBe(0)
})
