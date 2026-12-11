/** 训练控制面接线层用例：临时台账上验证工厂装配与路由转调。覆盖：未匹配路径返回 null；
 *  匹配路径返回 { status, body } 且鉴权动作照常发起；无权限时错误原样抛出（不旁路）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthorizationError, type Principal, type ResourceScope } from '../src/policy.js';
import { TrainingLedger } from '../src/training.js';
import type { TrainingServiceAction } from '../src/training/training-http-service.js';
import { createTrainingWiring, type TrainingWiring } from '../src/wiring/training-wiring.js';

const principal: Principal = { actorId: 'op-training', kind: 'operator' };

const isAuthorizationError = (code: string) => (error: unknown) =>
  error instanceof AuthorizationError && error.code === code;

/** 临时目录里自建台账；deny 给定时该动作被拒，鉴权动作记下来备查。 */
const openWiring = (deny?: TrainingServiceAction): {
  wiring: TrainingWiring;
  actions: TrainingServiceAction[];
  close(): void;
} => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-training-wiring-'));
  const ledger = new TrainingLedger(join(root, 'training-ledger.json'), () => '2026-12-10T00:00:00Z');
  const actions: TrainingServiceAction[] = [];
  const wiring = createTrainingWiring({
    ledger,
    authorize: (_principal: Principal, action: TrainingServiceAction, _resource?: ResourceScope) => {
      actions.push(action);
      if (action === deny) throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED', action);
    },
    now: () => '2026-12-10T00:00:00Z',
  });
  return {
    wiring,
    actions,
    close: () => rmSync(root, { recursive: true, force: true }),
  };
};

const bodyOf = (value: unknown) => async () => value;

test('未匹配路径返回 null，匹配路径返回 { status, body }', async () => {
  const opened = openWiring();
  try {
    const { wiring } = opened;
    // 不是训练路由：方法与路径都不匹配，返回 null 交回挂接方。
    assert.equal(
      await wiring.handle('GET', ['api', 'delivery-packages', 'pkg-1'], new URLSearchParams(), bodyOf(undefined), principal),
      null,
    );
    assert.equal(
      await wiring.handle('POST', ['api', 'training'], new URLSearchParams(), bodyOf(undefined), principal),
      null,
    );

    const listed = await wiring.handle(
      'GET', ['api', 'training', 'projects'], new URLSearchParams(), bodyOf(undefined), principal,
    );
    assert.equal(listed?.status, 200);
    assert.deepEqual((listed?.body as { items: unknown[] }).items, []);
    // api 前缀可省，匹配口径与服务层一致。
    const bare = await wiring.handle('GET', ['training', 'projects'], new URLSearchParams(), bodyOf(undefined), principal);
    assert.equal(bare?.status, 200);
    assert.deepEqual(opened.actions, ['training.read', 'training.read']);
  } finally {
    opened.close();
  }
});

test('无权限时抛授权错误，不返回 null 也不自行放行', async () => {
  const opened = openWiring('training.read');
  try {
    await assert.rejects(
      opened.wiring.handle('GET', ['api', 'training', 'projects'], new URLSearchParams(), bodyOf(undefined), principal),
      isAuthorizationError('PLATFORM_AUTHORIZATION_DENIED'),
    );
    assert.deepEqual(opened.actions, ['training.read']);
  } finally {
    opened.close();
  }
});
