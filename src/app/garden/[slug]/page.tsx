import { ContentDetail, contentMetadata, type DetailParams } from "@/components/content/ContentPages";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function generateMetadata({ params }: { params: DetailParams }) {
    return contentMetadata("garden_note", params);
}

export default function Page({ params }: { params: DetailParams }) {
    return <ContentDetail kind="garden_note" params={params} />;
}
