import { permanentRedirect } from "next/navigation";

/** Old Route URL. FreeRoute at /freeroute is the one surface; 308 so bookmarks update. */
export default function ProxyAliasPage(): never {
  permanentRedirect("/freeroute");
}
