/** Local API source kind: tasks that local scripts submit through the management API with the state directory's token. */
import { z } from 'zod'
import type { SourceKind } from './kind.ts'

export const SOURCE = 'local'
/** The actor a submission carries; the Policy's allowed list for this Source admits it as an explicit request. */
export const LOCAL_ACTOR = 'local-script'

export const LocalPolicySchema = z.object({
  allowed: z.array(z.object({ id: z.string().regex(/^[\w][\w.-]{0,199}$/) }).strict()).default([{ id: LOCAL_ACTOR }]),
}).strict()
export type LocalPolicy = z.infer<typeof LocalPolicySchema>

export const localKind: SourceKind = {
  kind: SOURCE,
  title: { zh: '本机接口', en: 'Local API' },
  description: { zh: '本机脚本用状态目录里的令牌，通过管理接口提交的任务。', en: 'Tasks that local scripts submit through the management API with the token in the state directory.' },
  schema: z.object({}).strict(),
  fields: [],
  health: [],
  policy: {
    schema: LocalPolicySchema,
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '能提交任务的本机身份', en: 'Local identities that may submit tasks' },
      hint: { zh: '本机脚本提交任务时以此身份进入评估；列表默认含本机调用方 local-script。', en: 'A submission enters the Eval as one of these identities; the list carries the local caller local-script by default.' },
      columns: [{ key: 'id', type: 'text', label: { zh: '身份', en: 'Identity' }, pattern: '[\\w][\\w.-]*' }] }],
    explicit: { zh: '本机脚本读取状态目录里的 api-token，向管理接口提交任务。', en: 'A local script reads the state directory\'s api-token and submits a task through the management API.' },
  },
}
