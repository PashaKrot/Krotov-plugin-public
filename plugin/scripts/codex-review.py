"""One fixed read-only review per local systemd socket connection."""
import asyncio
import json
import sys
import websockets

from pathlib import Path

ROOM = '/run/krotov-review-room'
DISABLE = ('apps code_mode code_mode_only context_management current_time_reminder deferred_executor '
           'enable_fanout goals hooks image_generation memories multi_agent multi_agent_v2 plugins '
           'request_permissions_tool shell_snapshot shell_tool standalone_web_search token_budget '
           'tool_suggest unified_exec view_image').split()

def obj(**props):
    return dict(type='object', additionalProperties=False, required=list(props), properties=props)

string = {'type':'string'}
SCHEMAS = {
    'outcome':obj(verdict=dict(type='string', enum=['continue','done','wait','unrelated','uncertain'])),
    'side':obj(answer=string),
    'learning':obj(entries=dict(type='array', items=obj(
        kind=dict(type='string',enum=['user','memory','skill']),key=string,text=string,
        triggers=dict(type='array',items=string),evidence=dict(type='array',items=dict(type='integer'))))),
}

async def review(request, backend_socket):
    if set(request) != {'kind','prompt'} or request['kind'] not in SCHEMAS:
        raise ValueError('unsupported request')
    prompt = request['prompt']
    if not isinstance(prompt,str) or not 1 <= len(prompt) <= 120000:
        raise ValueError('invalid review')
    async with websockets.unix_connect(backend_socket,'ws://localhost',open_timeout=5,close_timeout=2,max_size=8*1024*1024) as ws:
        async def send(data):
            await ws.send(json.dumps(data,ensure_ascii=False))
        async def rpc(i,method,**params):
            await send(dict(id=i,method=method,params=params))
            while True:
                data=json.loads(await ws.recv())
                if 'method' in data:
                    if 'id' in data: raise RuntimeError('unexpected interaction')
                    continue
                if data.get('id')==i:
                    if 'error' in data: raise RuntimeError(method)
                    return data['result']
        await rpc(1,'initialize',clientInfo=dict(name='krot_readonly_review',version='1.0.0'),
                  capabilities=dict(experimentalApi=True,requestAttestation=False))
        await send(dict(method='initialized'))
        account=await rpc(2,'account/read',refreshToken=False)
        if (account.get('account') or {}).get('type')!='chatgpt':
            raise RuntimeError('account unavailable')
        effective=await rpc(3,'config/read',cwd=ROOM,includeLayers=False)
        opts={'features.'+key:False for key in DISABLE}
        opts.update({'cloud.skills.enabled':False,'skills.include_instructions':False,
                     'tools.experimental_request_user_input.enabled':False,'tools.update_plan.enabled':False,
                     'default_permissions':':read-only','web_search':'disabled',
                     'mcp_servers':{k:{'enabled':False} for k in effective['config'].get('mcp_servers',{}) or {}}})
        res=await rpc(4,'thread/start',cwd=ROOM,ephemeral=True,sandbox='read-only',approvalPolicy='never',
                      runtimeWorkspaceRoots=[],environments=[],dynamicTools=[],selectedCapabilityRoots=[],
                      baseInstructions='Analyse only the supplied JSON data. No external actions, no tools. Output only the requested JSON.',
                      config=opts)
        thread=res['thread']
        if not (thread.get('ephemeral') is True and res.get('approvalPolicy')=='never' and
                (res.get('sandbox') or {}).get('type')=='readOnly' and thread.get('id')):
            raise RuntimeError('unsafe review context')
        tid=thread['id']
        turn=await rpc(5,'turn/start',threadId=tid,effort='low',
                       input=[dict(type='text',text=prompt,text_elements=[])],outputSchema=SCHEMAS[request['kind']])
        turn_id=turn['turn']['id']
        final=None
        try:
            while True:
                data=json.loads(await ws.recv())
                if 'id' in data and 'method' in data:
                    raise RuntimeError('unexpected interaction')
                params=data.get('params') or {}
                if params.get('threadId')!=tid: continue
                method=data.get('method')
                if method=='item/completed' and params.get('turnId')==turn_id:
                    item=params.get('item') or {}
                    if item.get('type')=='agentMessage' and item.get('phase')!='commentary':
                        final=item.get('text')
                    elif item.get('type') in ('commandExecution','dynamicToolCall','mcpToolCall','fileChange'):
                        raise RuntimeError('unexpected tool')
                if method=='turn/completed' and params['turn'].get('id')==turn_id:
                    turn_id=None
                    if params['turn'].get('status')!='completed' or not final or len(final)>10000:
                        raise RuntimeError('empty response')
                    result=json.loads(final)
                    if set(result)!=set(SCHEMAS[request['kind']]['required']):
                        raise ValueError('response schema')
                    return result
        finally:
            if turn_id:
                await send(dict(id=6,method='turn/interrupt',params=dict(threadId=tid,turnId=turn_id)))

if __name__=='__main__':
    try:
        # The worker is installed next to the root-owned backend configuration loader.
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        from root_backend import load_config
        backend = load_config()
        packet=sys.stdin.buffer.readline(512001)
        if not packet.endswith(b'\n') or len(packet)>512000: raise ValueError('size')
        payload=json.loads(packet)
        result=asyncio.run(asyncio.wait_for(review(payload, backend.socket),timeout=82))
        print(json.dumps(result,ensure_ascii=False),flush=True)
    except Exception as exc:
        # Never put conversation, tokens, server output or account identifiers in journald.
        reason=str(exc) if isinstance(exc,RuntimeError) and str(exc) in (
            'account unavailable','thread/start','turn/start','config/read','empty response','unsafe review context',
            'unexpected interaction','unexpected tool') else type(exc).__name__
        print('review failed',reason,file=sys.stderr,flush=True)
        print('{"error":"unavailable"}',flush=True)
