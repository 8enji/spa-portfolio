import { ContentDetail, contentMetadata, type DetailParams } from "@/components/content/ContentPages";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function generateMetadata({ params }: { params: DetailParams }) {
    return contentMetadata("music_review", params);
}

export default function Page({ params }: { params: DetailParams }) {
    return <ContentDetail kind="music_review" params={params} />;
}
