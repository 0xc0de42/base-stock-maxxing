"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { preloadClankerAssets } from "./useClankerAssets";
import { FusionLoader, FUSION_MOTION_CSS } from "./Brand";
import { FusionView } from "./FusionView";
import { buildDemoChain, createDemoBackend, type DemoChain } from "./demo";
import type { Address, Params } from "./core";
import type { FusionRuntime } from "./ports";
import messages from "./i18n.json";

const DEMO_ACCOUNT: Address = "0x0000000000000000000000000000000000000001";
export default function StandaloneApp() {
  const [catalogReady, setCatalogReady] = useState(false);
  const [catalogError, setCatalogError] = useState("");
  const [loadAttempt, setLoadAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setCatalogError("");
    void preloadClankerAssets().then(() => { if (active) setCatalogReady(true); })
      .catch(() => { if (active) setCatalogError("We couldn’t load the token lists. Please try again."); });
    return () => { active = false; };
  }, [loadAttempt]);
  const [account,setAccount] = useState<Address>();
  const [locale,setLocale] = useState<"en"|"zh">("en");
  const [notice,setNotice] = useState("");
  const accountRef = useRef(account);
  accountRef.current = account;
  const state = useRef<DemoChain|null>(null);
  const backend = useMemo(()=>{
    state.current ??= buildDemoChain();
    return createDemoBackend(state.current,()=>accountRef.current);
  },[]);
  const runtime: FusionRuntime = {
    backend,
    wallet:{address:account,isConnected:!!account,isWrongNetwork:false,connect:()=>setAccount(DEMO_ACCOUNT),switchChain:async()=>{}},
    i18n:{locale,t:(key:string,fallback?:string,params?:Params)=>{
      const dictionary:Record<string,string> = messages[locale];
      return Object.entries(params??{}).reduce((text,[name,value])=>text.replaceAll(`{${name}}`,String(value)),dictionary[key]??fallback??key);
    }},
    notify:{success:setNotice,error:setNotice,warning:setNotice,info:setNotice},
  };
  if (!catalogReady) return <main className="grid min-h-screen place-items-center bg-[#070808] p-6 text-white">
    <style>{FUSION_MOTION_CSS}</style>
    <div className="flex max-w-md flex-col items-center gap-5 text-center">
      <FusionLoader className="h-36 w-36" />
      {catalogError ? <><p role="alert">{catalogError}</p><button type="button" onClick={() => setLoadAttempt(value => value + 1)} className="border border-white/30 px-5 py-2">Retry loading assets</button></>
        : <p role="status">Loading All, Clanckr, and Trending assets…</p>}
    </div>
  </main>;
  return <>
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-neutral-950 px-4 py-2 text-xs text-neutral-300">
      <span>{locale==="en"?"Demo preview · simulated prices, balances and transactions":"演示预览 · 价格、余额与交易均为模拟"}</span>
      <div className="flex items-center gap-3">
        <button onClick={()=>setAccount(account?undefined:DEMO_ACCOUNT)}>{locale==="en"?(account?"Disconnect demo wallet":"Connect demo wallet"):(account?"断开演示钱包":"连接演示钱包")}</button>
        <select aria-label="Language" value={locale} onChange={event=>setLocale(event.target.value as "en"|"zh")} className="bg-neutral-900 p-1"><option value="en">English</option><option value="zh">中文</option></select>
      </div>
    </div>
    <FusionView runtime={runtime}/>
    {notice&&<div role="status" className="fixed bottom-24 right-4 z-[100] max-w-sm rounded-lg border border-white/20 bg-neutral-900 p-4 text-sm text-white"><span>{notice}</span><button aria-label="Dismiss notification" onClick={()=>setNotice("")} className="ml-4">×</button></div>}
  </>;
}
