import { FiMonitor, FiServer, FiArrowRight, FiLock } from 'react-icons/fi';

/** Real text, rather than a marketing image with inaccurate speed and size guarantees. */
export default function TransferPath() {
  return (
    <figure className="rounded-2xl border border-blue-100 bg-blue-50/50 p-4 sm:p-5">
      <div className="mx-auto mb-5 flex max-w-xs items-center gap-3 rounded-xl border border-blue-100 bg-white p-3">
        <FiServer aria-hidden="true" className="shrink-0 text-blue-700" size={23} />
        <div className="text-left">
          <p className="text-sm font-semibold text-gray-800">Signaling server</p>
          <p className="text-xs text-gray-600">Connects peers using temporary room and network metadata.</p>
        </div>
      </div>
      <div className="flex items-center justify-between gap-2 text-center sm:gap-4">
        <div className="flex min-w-0 flex-1 flex-col items-center gap-2 rounded-xl border border-blue-100 bg-white p-3">
          <FiMonitor aria-hidden="true" className="text-blue-700" size={28} />
          <span className="text-xs font-semibold text-gray-800 sm:text-sm">Sender</span>
        </div>
        <div className="flex min-w-0 flex-1 flex-col items-center gap-1 text-blue-800">
          <FiArrowRight aria-hidden="true" size={24} />
          <span className="flex items-center justify-center gap-1 text-xs font-semibold"><FiLock aria-hidden="true" /> Encrypted file data</span>
        </div>
        <div className="flex min-w-0 flex-1 flex-col items-center gap-2 rounded-xl border border-blue-100 bg-white p-3">
          <FiMonitor aria-hidden="true" className="text-blue-700" size={28} />
          <span className="text-xs font-semibold text-gray-800 sm:text-sm">Receiver</span>
        </div>
      </div>
      <figcaption className="mt-4 text-center text-xs leading-relaxed text-gray-600">
        Files travel through WebRTC, directly when possible. A configured TURN relay may carry encrypted traffic.
        Browser storage and network conditions determine supported file sizes and speeds.
      </figcaption>
    </figure>
  );
}
