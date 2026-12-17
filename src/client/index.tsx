/**
 * Synapse 配置面板：共享宿主字段模板，并通过 dsh-config-api 挂载管理表格与配置弹窗。
 */
import * as React from "react";
import {
  mountPluginConfig,
  type ClientConfigContextLike,
  type ConfigDialogOptions,
  type ConfigDialogProps,
  type ConfigPanelOptions,
} from "@dsh-plugin/dsh-config-api/client";
import { Arco, installArco } from "./arco.js";
import { moduleFields } from "../feature-config.js";
import { Fields, DIALOG_CSS, setAt } from "./fields.js";
import type { GithubRepository, SynapseConfig } from "../types.js";
import { SkillsPanel } from "./skills.js";
import { McpPanel } from "./mcp.js";
import { MemoryImportPanel } from "./memory.js";
import { ReviewsPanel } from "./reviews.js";
import { ActivityPanel } from "./activity.js";
import { GithubRepositories } from "./github-repositories.js";
import { SettingsPanel } from "./settings-panel.js";

export const name = "@dsh-plugin/dsh-synapse";
export const inject = ["slots"];

function StyleTag() {
  return <style data-synapse-config="">{DIALOG_CSS}</style>;
}

function SpeechApiKeyLink() {
  return (
    <Arco.Link
      href="https://breezeblue.ai/zh?code=MQC8R5"
      target="_blank"
      rel="noopener noreferrer"
    >
      点击获取 API KEY
    </Arco.Link>
  );
}

function ModulesEditor({
  value,
  setValue,
  errors,
}: ConfigDialogProps<SynapseConfig["modules"]>) {
  return (
    <div className="synapse-config-form">
      <StyleTag />
      <Fields
        fields={moduleFields}
        draft={value}
        path={[]}
        onChange={(path, next) => setValue(setAt(value, path, next))}
        errors={errors}
        prefix="synapse-modules"
      />
    </div>
  );
}

function PromptEditor({
  value,
  setValue,
  saving,
  errors,
}: ConfigDialogProps<string>) {
  return (
    <div className="synapse-config-form">
      <StyleTag />
      <div className="synapse-config-control">
        <label className="synapse-config-label" htmlFor="synapse-learning-prompt">
          系统提示词
        </label>
        <textarea
          id="synapse-learning-prompt"
          rows={16}
          value={value ?? ""}
          disabled={saving}
          onChange={(event) => setValue(event.target.value)}
        />
        <p className="synapse-config-help">
          保存后对下一次请求生效。留空时不注入此段要求。
        </p>
        {Object.entries(errors).map(([key, message]) => (
          <p key={key} className="synapse-config-error">
            {message}
          </p>
        ))}
      </div>
    </div>
  );
}

export const SYNAPSE_DIALOGS: ConfigDialogOptions<any>[] = [
  {
    id: "github-repositories",
    configId: "dsh-synapse",
    field: ["github", "repositories"],
    title: "GitHub 仓库连接",
    component: GithubRepositories,
  },
  {
    id: "modules-editor",
    configId: "dsh-synapse",
    field: ["modules"],
    title: "编辑聊天与通知功能",
    component: ModulesEditor,
  },
  {
    id: "memory-prompt-editor",
    configId: "dsh-synapse",
    field: ["memory", "memoryPrompt"],
    title: "编辑记录规则",
    component: PromptEditor,
  },
  {
    id: "skill-prompt-editor",
    configId: "dsh-synapse",
    field: ["memory", "skillPrompt"],
    title: "编辑总结规则",
    component: PromptEditor,
  },
];

export const SYNAPSE_PANELS: ConfigPanelOptions[] = [
  {
    id: "synapse-settings",
    configId: "dsh-synapse",
    component: SettingsPanel,
  },
  ...(
    [
      ["skills", SkillsPanel],
      ["mcp", McpPanel],
      ["memory-import", MemoryImportPanel],
      ["reviews", ReviewsPanel],
      ["activity", ActivityPanel],
      ["speech-api-key", SpeechApiKeyLink],
    ] as const
  ).map(([id, component]) => ({
    id,
    configId: "dsh-synapse",
    component,
  })),
];

export function apply(ctx: ClientConfigContextLike & {
  effect?(fn: () => (() => void) | void): unknown;
}) {
  const releaseArco = installArco();
  const mounted = mountPluginConfig(ctx, {
    id: "dsh-synapse",
    packageName: "@dsh-plugin/dsh-synapse",
    dialogs: SYNAPSE_DIALOGS,
    panels: SYNAPSE_PANELS,
  });
  ctx.effect?.(() => () => {
    mounted.dispose();
    releaseArco();
  });
}
