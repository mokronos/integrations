import { Braces, Plug, Terminal } from "lucide-react"

import { AgentConnect, ApiKeyAlternative } from "@/components/profiles/agent-connect"
import { CopyField } from "@/components/ui/copy-field"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import {
  cliConfiguration,
  cliInstallCommand,
  cliLoginCommand,
  skillInstallCommand,
  tsClientExample,
  tsClientInstallCommand
} from "@/lib/connect"

export function ConnectTabs({
  profileName,
  gatewayUrl,
  mcpUrl,
  apiKey
}: {
  readonly profileName: string
  readonly gatewayUrl: string
  readonly mcpUrl: string
  readonly apiKey: string
}) {
  const example = tsClientExample(gatewayUrl, apiKey)
  return (
    <Tabs defaultValue="mcp">
      <TabsList>
        <TabsTrigger value="mcp">
          <Plug />
          MCP
        </TabsTrigger>
        <TabsTrigger value="cli">
          <Terminal />
          CLI + skill
        </TabsTrigger>
        <TabsTrigger value="ts">
          <Braces />
          TypeScript
        </TabsTrigger>
      </TabsList>
      <TabsContent value="cli" className="space-y-3">
        <Step label="1. Install the CLI">
          <CopyField value={cliInstallCommand} label="Install command" />
        </Step>
        <Step label="2. Add the skill to your agent">
          <CopyField value={skillInstallCommand} label="Skill command" />
        </Step>
        <Step label="3. Log in">
          <CopyField value={cliLoginCommand(gatewayUrl)} label="Login command" />
          <p className="text-muted-foreground text-xs">
            It shows a link and a code. Approve the code in your browser and choose this profile.
          </p>
        </Step>
        <ApiKeyAlternative
          snippet={{ label: "CLI configuration with an API key", value: cliConfiguration(gatewayUrl, apiKey) }}
        />
      </TabsContent>
      <TabsContent value="mcp">
        <AgentConnect profileName={profileName} url={mcpUrl} apiKey={apiKey} />
      </TabsContent>
      <TabsContent value="ts" className="space-y-3">
        <Step label="1. Install the client">
          <CopyField value={tsClientInstallCommand} label="Install command" />
        </Step>
        <Step label="2. Call the gateway">
          <CopyField value={example} label="TypeScript example" multiline />
        </Step>
      </TabsContent>
    </Tabs>
  )
}

function Step({ label, children }: { readonly label: string; readonly children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <p className="text-sm">{label}</p>
      {children}
    </div>
  )
}
