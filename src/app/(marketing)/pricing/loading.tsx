export default function Loading() {
  return (
    <div aria-busy="true" aria-label="Loading" className="min-h-dvh bg-[#0f0f14] px-5 py-24">
      <div aria-hidden="true" className="mx-auto h-2 w-48 overflow-hidden rounded-full bg-white/10">
        <div className="loading-bar h-full w-1/3 rounded-full bg-accent" />
      </div>
    </div>
  );
}
