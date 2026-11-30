import Link from "next/link";
import {
  Activity,
  AppWindow,
  Boxes,
  ChevronRight,
  GitBranch,
  KeyRound,
  KeySquare,
  Network,
  Rocket,
  Server,
  Settings,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Waypoints,
  type LucideIcon,
} from "lucide-react";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { Panel } from "@/components/ui/Panel";
import { VaultSealBar } from "@/components/vault/VaultSealBar";
import { OverviewStatus } from "./OverviewStatus";

type Destination = { href: string; title: string; body: string; icon: LucideIcon };

type Group = { id: string; title: string; description: string; links: readonly Destination[] };

const GROUPS: readonly Group[] = [
  {
    id: "custody",
    title: "Keys and custody",
    description: "Store keys once, check they work, hand them out safely.",
    links: [
      {
        href: "/vault",
        title: "Vault",
        body: "Every stored key, its health check, fallback order and reveal.",
        icon: KeyRound,
      },
      {
        href: "/keys",
        title: "Keys",
        body: "Get a Cortex key, bring your own, or add free provider keys.",
        icon: KeySquare,
      },
      {
        href: "/keys#free",
        title: "Get free keys",
        body: "A short checklist: register a free provider, then save its key.",
        icon: Sparkles,
      },
      {
        href: "/grant",
        title: "App grants",
        body: "A local app asked for a key. Match its code, then grant it.",
        icon: AppWindow,
      },
    ],
  },
  {
    id: "models",
    title: "Models and routing",
    description: "Which providers you can use and how requests reach them.",
    links: [
      {
        href: "/providers",
        title: "Providers",
        body: "Paste a provider key once. OpenVault tests it, then stores it.",
        icon: Boxes,
      },
      {
        href: "/freeroute",
        title: "FreeRoute",
        body: "The pooled gateway Cortex uses, with role routing and spend caps.",
        icon: Waypoints,
      },
      {
        href: "/engine",
        title: "Engine",
        body: "Models you can run, grouped by providers whose keys pass checks.",
        icon: Server,
      },
    ],
  },
  {
    id: "ship",
    title: "Build and ship",
    description: "Deploy from this machine, with a policy check before anything leaves.",
    links: [
      {
        href: "/ship",
        title: "Ship",
        body: "Pick a folder or GitHub repo. OpenVault detects the stack and deploys.",
        icon: Rocket,
      },
      {
        href: "/ship/cicd",
        title: "CI/CD",
        body: "Plan and run FreeBuild jobs, on this machine first.",
        icon: GitBranch,
      },
      {
        href: "/gate",
        title: "Gate",
        body: "Run a policy check on demand. It never runs on its own.",
        icon: Shield,
      },
    ],
  },
  {
    id: "system",
    title: "This computer",
    description: "Hardware, local peers and how OpenVault is set up here.",
    links: [
      {
        href: "/detect",
        title: "Detect",
        body: "Hardware for running models, and where data slows down. Live or demo is always labeled.",
        icon: Activity,
      },
      {
        href: "/system",
        title: "Control",
        body: "Bind policy and the plan catalog for this install.",
        icon: SlidersHorizontal,
      },
      {
        href: "/peers",
        title: "Peers",
        body: "Handshake between OpenVault, Cortex and OpenIDE.",
        icon: Network,
      },
      {
        href: "/settings",
        title: "Settings",
        body: "Clipboard watch, admin access, theme and connection details.",
        icon: Settings,
      },
    ],
  },
];

export default function HomePage() {
  return (
    <PageContainer>
      <PageHeader
        title="Overview"
        description="Your local AI vault. Keys, routing, shipping and the policy gate, all on this computer."
      />
      <VaultSealBar />

      <OverviewStatus />

      <div className="mt-8 grid gap-6 lg:grid-cols-2">
        {GROUPS.map((group) => (
          <Panel
            key={group.id}
            flush
            title={group.title}
            description={group.description}
            className="overflow-hidden"
          >
            {group.links.map((item) => {
              const Icon = item.icon;
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  className="group flex items-center gap-3 px-6 py-3.5 transition-colors hover:bg-accent/40 focus-visible:bg-accent/40 focus-visible:outline-none"
                >
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                    <Icon className="size-4" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-medium text-foreground">{item.title}</span>
                    <span className="block text-xs text-muted-foreground">{item.body}</span>
                  </span>
                  <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-foreground" />
                </Link>
              );
            })}
          </Panel>
        ))}
      </div>
    </PageContainer>
  );
}
