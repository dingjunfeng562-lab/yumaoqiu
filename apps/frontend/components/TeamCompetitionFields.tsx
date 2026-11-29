'use client';

import { Alert, Button, Form, Input, InputNumber, Select, Space, Switch, Typography } from 'antd';
import { ArrowDownOutlined, ArrowUpOutlined, DeleteOutlined, PlusOutlined } from '@ant-design/icons';

export const TEAM_EVENT_OPTIONS = [
  { value: 'MENS_SINGLES', label: '男单' }, { value: 'WOMENS_SINGLES', label: '女单' },
  { value: 'MENS_DOUBLES', label: '男双' }, { value: 'WOMENS_DOUBLES', label: '女双' },
  { value: 'MIXED_DOUBLES', label: '混双' },
];
/** 团体赛每场最多的出场项目数，同一项目可以重复。与后端 TEAM_ITEM_MAX 保持一致。 */
export const TEAM_ITEM_MAX = 7;
export const TEAM_SCORING_OPTIONS = [
  { value: 'FIFTEEN_ONE', label: '15 分 1 局' }, { value: 'FIFTEEN_BO3', label: '15 分 3 局 2 胜' },
  { value: 'TWENTYONE_BO3', label: '21 分 3 局 2 胜' }, { value: 'THIRTYONE_BO3', label: '31 分 3 局 2 胜' },
];
export const TEAM_APPEARANCE_OPTIONS = [
  { value: 1, label: '不允许兼项' },
  { value: 2, label: '最多兼两项' },
  { value: 0, label: '兼项不限' },
];
export const teamAppearanceLabel = (limit: number) => TEAM_APPEARANCE_OPTIONS.find(option => option.value === limit)?.label ?? '最多兼两项';
export const TEAM_FORMAT_OPTIONS = [
  { value: 'GROUP_ROUND_ROBIN', label: '小组赛' },
  { value: 'GROUP_PLUS_KNOCKOUT', label: '小组赛 + 淘汰赛' },
  { value: 'SINGLE_ELIMINATION', label: '单淘汰赛（兼容）' },
  { value: 'ROUND_ROBIN', label: '小组赛（单组循环）' },
  { value: 'CHASE', label: '追分赛（累计分）' },
];
export const teamFormatLabel = (format?: string) => TEAM_FORMAT_OPTIONS.find(option => option.value === format)?.label ?? '单淘汰赛（兼容）';
export const TEAM_THIRD_PLACE_OPTIONS = [
  { value: 'BY_RECORD', label: '不打季军赛，按成绩排第三、四名' },
  { value: 'SHARED', label: '不打季军赛，两队并列第三' },
  { value: 'PLAYOFF', label: '加赛季军赛' },
];
const hasKnockout = (format?: string) => format === 'SINGLE_ELIMINATION' || format === 'GROUP_PLUS_KNOCKOUT' || format === 'CHASE';
const isGroupKnockout = (format?: string) => format === 'GROUP_PLUS_KNOCKOUT' || format === 'CHASE';
export const teamFormatPayload = (values: { format?: string; groupCount?: number; advancePerGroup?: number; thirdPlaceMode?: string; chaseTarget?: number; chaseBreakpoints?: string; chaseDeuce?: boolean; chaseGames?: number }) => ({
  format: values.format ?? 'SINGLE_ELIMINATION',
  groupCount: values.format === 'SINGLE_ELIMINATION' ? null : values.format === 'ROUND_ROBIN' ? 1 : values.groupCount ?? 1,
  advancePerGroup: values.format === 'GROUP_PLUS_KNOCKOUT' || values.format === 'CHASE' ? values.advancePerGroup ?? 2 : null,
  thirdPlaceMode: values.thirdPlaceMode ?? 'BY_RECORD',
  chaseConfig: values.format === 'CHASE' ? {
    target: values.chaseTarget ?? 55,
    breakpoints: (values.chaseBreakpoints ?? '').split(/[，,\s]+/).map((item) => Number(item)).filter((item) => Number.isFinite(item) && item > 0),
    deuce: values.chaseDeuce === true,
    gamesToWin: values.chaseGames ?? 2,
  } : null,
});
export const teamDefaults = {
  maxPlayerAppearances: 2, playAllMatches: false, winThreshold: 3, isPublished: false,
  scoringRule: 'TWENTYONE_BO3', scoringMode: 'CAPPED_30',
  format: 'GROUP_ROUND_ROBIN', groupCount: 1, advancePerGroup: 2, thirdPlaceMode: 'BY_RECORD',
  items: TEAM_EVENT_OPTIONS.map(item => ({ eventType: item.value })),
  chaseTarget: 55, chaseBreakpoints: '11,22,33,44', chaseDeuce: false, chaseGames: 2,
};

export default function TeamCompetitionFields({ formatLocked = false }: { formatLocked?: boolean }) {
  const form = Form.useFormInstance();
  const items = Form.useWatch('items', form) ?? [];
  const format = Form.useWatch('format', form);
  return <>
    {/* 团体赛不单独起名：挂在组别下，名称自动取「组别名团体赛」，组别改名时一起改。 */}
    <Form.Item name="format" label="赛制" rules={[{ required: true }]}><Select disabled={formatLocked} options={TEAM_FORMAT_OPTIONS} onChange={value => { if (value === 'ROUND_ROBIN') form.setFieldsValue({ groupCount: 1, advancePerGroup: null }); }} /></Form.Item>
    {format === 'ROUND_ROBIN' && <Alert showIcon type="info" style={{ marginBottom: 16 }} title="全部团体同组，每两队交手一次" description="全部对阵打完即结束比赛，依次比较胜场、胜次、净胜分，再比较两队相互胜负。胜次为正式子项获胜数；净胜分为正式子项每局得分减失分的合计，补打不计入。6 队共 5 轮、15 场团体对阵，每轮最多使用 3 片场地。" />}
    {format === 'CHASE' && <>
      <Alert showIcon type="info" style={{ marginBottom: 16 }} title="追分赛：累计分制" description="局内双方累计得分不清零，任一方先到下一个节点时双方换人；先到目标分的一方赢下本局，赢够局数赢下本场。" />
      <Space wrap size={16}>
        <Form.Item name="chaseTarget" label="目标分" rules={[{ required: true }]}>
          <InputNumber min={5} max={199} precision={0} />
        </Form.Item>
        <Form.Item name="chaseBreakpoints" label="换人节点" extra="逗号分隔，如 11,22,33,44；个数应为项目数减 1">
          <Input style={{ width: 220 }} />
        </Form.Item>
        <Form.Item name="chaseGames" label="几局几胜" rules={[{ required: true }]}>
          <InputNumber min={1} max={5} precision={0} />
        </Form.Item>
        <Form.Item name="chaseDeuce" label="加分（净胜 2 分）" valuePropName="checked">
          <Switch checkedChildren="加分" unCheckedChildren="不加分" />
        </Form.Item>
      </Space>
    </>}
    {format !== 'SINGLE_ELIMINATION' && <Form.Item name="groupCount" label="小组数量" rules={[{ required: format !== 'ROUND_ROBIN', message: '请填写小组数量' }]} extra={format === 'ROUND_ROBIN' ? '单组循环固定为 1 组。' : '填 1 为单组循环，填 2 或以上为多组循环；每组至少 2 支队伍。'}>
      <InputNumber disabled={formatLocked || format === 'ROUND_ROBIN'} min={1} precision={0} />
    </Form.Item>}
    {isGroupKnockout(format) && <Form.Item name="advancePerGroup" label="每组晋级队数" rules={[{ required: true, message: '请填写晋级队数' }]} extra="晋级队数不能超过最小小组队数，总晋级队数至少为 2。淘汰赛中小组第一优先轮空，同组队伍尽量分在不同半区、晚相遇。">
      <InputNumber disabled={formatLocked} min={1} precision={0} />
    </Form.Item>}
    {hasKnockout(format) && <Form.Item name="thirdPlaceMode" label="第三名" extra="加赛季军赛时，两场半决赛的负者再打一场团体对阵决出三、四名；须 4 队及以上进入淘汰赛。淘汰赛对阵生成后不能再增加或取消季军赛，另外两项随时可改。">
      <Select options={TEAM_THIRD_PLACE_OPTIONS} />
    </Form.Item>}
    <Form.Item name="maxPlayerAppearances" label="兼项规则" rules={[{ required: true }]} extra="按同一场团体对阵计算，下一轮重新计算。每队人数不限，不限制男女人数；出场选手仍须符合各项目的性别要求。">
      <Select options={TEAM_APPEARANCE_OPTIONS} />
    </Form.Item>
    <Form.Item label="项目出场顺序" required extra={`最多 ${TEAM_ITEM_MAX} 项，同一项目可以重复（如三单两双）；用上下箭头调整顺序；各子项的出场选手在对阵确定后手动填报。`}>
      <Form.List name="items" rules={[{ validator: async (_, value) => { if (!value?.length) throw new Error('至少选择一个项目'); } }]}>
        {(fields, { add, remove, move }, { errors }) => <Space orientation="vertical" style={{ width: '100%' }}>
          {fields.map((field, index) => <Space key={field.key} wrap>
            <Typography.Text>第 {index + 1} 项</Typography.Text>
            <Form.Item name={[field.name, 'eventType']} noStyle rules={[{ required: true }]}>
              <Select style={{ width: 130 }} options={TEAM_EVENT_OPTIONS} />
            </Form.Item>
            <Button aria-label={`上移第${index + 1}项`} icon={<ArrowUpOutlined />} disabled={index === 0} onClick={() => move(index, index - 1)} />
            <Button aria-label={`下移第${index + 1}项`} icon={<ArrowDownOutlined />} disabled={index === fields.length - 1} onClick={() => move(index, index + 1)} />
            <Button aria-label={`移除第${index + 1}项`} icon={<DeleteOutlined />} disabled={fields.length === 1} onClick={() => remove(index)} />
          </Space>)}
          <Button icon={<PlusOutlined />} disabled={fields.length >= TEAM_ITEM_MAX} onClick={() => add({})}>添加项目</Button>
          <Form.ErrorList errors={errors} />
        </Space>}
      </Form.List>
    </Form.Item>
    <Form.Item name="winThreshold" label="团体对阵先赢几项获胜" rules={[{ required: true }]} extra="先达到此胜场数的队伍获胜。">
      <InputNumber min={1} max={Math.ceil(items.length / 2) || 1} precision={0} />
    </Form.Item>
    <Form.Item name="playAllMatches" label="胜负确定后继续比赛" valuePropName="checked" extra="开启后打完剩余子项并保留比分；正式比分、胜次和净胜分只统计到先赢够场数时，补打不影响排名。关闭时其余子项无需比赛。抽签后开启可恢复尚未开赛的剩余子项（已生成淘汰赛时不恢复）。">
      <Switch checkedChildren="继续比赛" unCheckedChildren="结束对阵" />
    </Form.Item>
    <Form.Item name="scoringRule" label="子项计分规则" rules={[{ required: true }]}><Select options={TEAM_SCORING_OPTIONS} /></Form.Item>
    <Form.Item name="scoringMode" label="平分规则" rules={[{ required: true }]}>
      <Select options={[{ value: 'CAPPED_30', label: '领先 2 分获胜，封顶分决胜' }, { value: 'STANDARD_GOLDEN', label: '到达目标分直接获胜（金球）' }]} />
    </Form.Item>
    <Space align="start" wrap>
      <Form.Item name="customGamePoint" label="自定义每局目标分" extra="留空使用上方预设"><InputNumber min={1} max={999} precision={0} /></Form.Item>
      <Form.Item name="customGameCap" label="自定义封顶分"><InputNumber min={1} max={999} precision={0} /></Form.Item>
      <Form.Item name="customGamesToWin" label="自定义先赢几局"><InputNumber min={1} max={9} precision={0} /></Form.Item>
    </Space>
    <Form.Item name="isPublished" label="公开展示" valuePropName="checked"><Switch /></Form.Item>
    <Form.Item name="description" label="说明"><Input.TextArea rows={2} /></Form.Item>
  </>;
}
