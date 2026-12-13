import { ContentIndex, type SearchParams } from "@/components/content/ContentPages";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export default function Page({ searchParams }: { searchParams: SearchParams }) {
    return <ContentIndex kind="blog_post" searchParams={searchParams} />;
}
