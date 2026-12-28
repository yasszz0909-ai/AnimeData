import { ConvexHttpClient } from "convex/browser";
import { anyApi } from "convex/server";
import { createAdapter } from "../src/sources";
const token=process.env.COLLECTOR_TOKEN; if(!token) throw new Error("token");
const sourceKey=process.env.RESTORE_SOURCE??"oploverz";
const slug=process.env.RESTORE_SLUG; if(!slug) throw new Error("slug");
const adapter=createAdapter(sourceKey); if(!adapter) throw new Error("adapter");
const detail=await adapter.fetchAnimeDetail(slug,"COMPLETED");
console.log(JSON.stringify({sourceKey,sourceId:detail.sourceId,title:detail.title,poster:detail.posterUrl,synopsis:detail.synopsis?.slice(0,60)},null,2));
if (process.env.RESTORE_APPLY==="1") {
  const client=new ConvexHttpClient(process.env.CONVEX_URL??"https://dusty-cobra-153.convex.cloud");
  const result=await client.mutation(anyApi.ingest.applyAnimeDetail,{token,sourceKey,sourceAnimeKey:detail.sourceId,sourceUrl:detail.sourceUrl,title:detail.title,alternativeTitle:detail.alternativeTitle??undefined,synopsis:detail.synopsis||undefined,posterUrl:detail.posterUrl??undefined,type:detail.type??undefined,year:detail.year??undefined,totalEpisodes:detail.totalEpisodes??undefined,genres:detail.genres,sourceStatus:detail.sourceStatus,episodes:[]});
  console.log(JSON.stringify(result));
}
