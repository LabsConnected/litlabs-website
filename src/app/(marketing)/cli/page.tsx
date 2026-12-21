import CliPageClient from "./CliPageClient";
import { buildMetadata } from "@/lib/seo";

export const metadata = buildMetadata({
  title: "LiTT CLI",
  description:
    "Install the LiTT CLI (@litlabs1/litt-cli) and work with LiTT from your terminal: health checks, typechecks, and deployment verification. Application generation is experimental.",
  path: "/cli",
});

export default function CliPage() {
  return <CliPageClient />;
}
