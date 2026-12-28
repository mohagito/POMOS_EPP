import React from 'react';
import {
  ArrowRightLeft,
  CheckCircle2,
  ClipboardList,
  LayoutDashboard,
  LogOut,
  PackagePlus,
  Warehouse,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext.tsx';
import { WorkspaceSection } from '../../types/index.ts';

interface SidebarNavProps {
  activeSection: WorkspaceSection;
  onSelectSection: (section: WorkspaceSection) => void;
  onPrefetchSection?: (section: WorkspaceSection) => void;
}

export const SidebarNav: React.FC<SidebarNavProps> = React.memo(({
  activeSection,
  onSelectSection,
  onPrefetchSection,
}) => {
  const { profile, accountRole, signOutOperator } = useAuth();
  const isManager = accountRole === 'MANAGER';

  const navItems: {
    id: WorkspaceSection;
    label: string;
    stageHint: string;
    icon: React.ReactNode;
    managerOnly?: boolean;
  }[] = [
    {
      id: 'dashboard',
      label: 'DASHBOARD',
      stageHint: 'Control',
      icon: <LayoutDashboard className="w-4 h-4 shrink-0" />,
      managerOnly: false,
    },
    {
      id: 'produce',
      label: 'PRODUCE',
      stageHint: 'S2 → S3',
      icon: <CheckCircle2 className="w-4 h-4 shrink-0" />,
      managerOnly: false,
    },
    {
      id: 'transfer',
      label: 'TRANSFER',
      stageHint: 'S1 → S2',
      icon: <ArrowRightLeft className="w-4 h-4 shrink-0" />,
      managerOnly: false,
    },
    {
      id: 'receive',
      label: 'RECEIVE',
      stageHint: 'S1',
      icon: <PackagePlus className="w-4 h-4 shrink-0" />,
      managerOnly: true,
    },
    {
      id: 'stock',
      label: 'STOCK',
      stageHint: 'S1 · S2 · S3',
      icon: <Warehouse className="w-4 h-4 shrink-0" />,
      managerOnly: false,
    },
    {
      id: 'traceability',
      label: 'TRACEABILITY',
      stageHint: 'QR & Log',
      icon: <ClipboardList className="w-4 h-4 shrink-0" />,
      managerOnly: true,
    },
  ];

  const visibleItems = navItems.filter(
    (item) => !item.managerOnly || isManager
  );

  return (
    <aside className="no-print w-full lg:w-52 bg-[#1E162B] text-slate-200 flex flex-col justify-between shrink-0 border-b lg:border-b-0 lg:border-r border-[#7F58AF]/25 select-none">
      <div className="p-3.5 space-y-4">
        <div className="flex items-center justify-center py-0.5">
          <button
            type="button"
            onClick={() => onSelectSection('dashboard')}
            className="flex items-center justify-center cursor-pointer focus:outline-none"
          >
            <img
              src="/assets/aistudio/EPP_NATUR_LOGO_ef7b83ec.webp"
              alt="E.P.P. Natur"
              className="h-11 w-auto object-contain"
            />
          </button>
        </div>

        <div className="p-2.5 rounded-xl bg-[#2A1F3D] border border-[#7F58AF]/30">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <div
                className={`w-7 h-7 rounded-full text-[11px] font-bold flex items-center justify-center shrink-0 font-mono border ${
                  isManager
                    ? 'bg-[#FEB326]/20 border-[#FEB326] text-[#FEB326]'
                    : 'bg-[#64C5EB]/20 border-[#64C5EB] text-[#64C5EB]'
                }`}
              >
                {isManager ? 'MG' : 'OP'}
              </div>
              <div className="min-w-0">
                <p className="text-[11px] font-bold text-white truncate">
                  {isManager ? 'Manager' : 'Operator'}
                </p>
                <p
                  className="text-[10px] text-[#64C5EB] truncate font-mono"
                  title={profile?.email || ''}
                >
                  {profile?.email || (isManager ? 'Full access' : 'Floor access')}
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={signOutOperator}
              title="Sign Out"
              aria-label="Sign Out"
              className="p-1.5 rounded-lg text-[#E84D8A] hover:bg-[#E84D8A]/15 transition-colors cursor-pointer shrink-0"
            >
              <LogOut className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        <nav aria-label="Main Navigation" className="space-y-1.5">
          <p className="px-2.5 text-[10px] font-semibold tracking-wider text-[#64C5EB]/80 uppercase">
            S1 → S2 → S3
          </p>
          <div className="flex lg:flex-col gap-1 overflow-x-auto pb-1 lg:pb-0">
            {visibleItems.map((item) => {
              const isActive = activeSection === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSelectSection(item.id)}
                  onMouseEnter={() => onPrefetchSection?.(item.id)}
                  onFocus={() => onPrefetchSection?.(item.id)}
                  className={`flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl text-xs font-bold tracking-wide transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    isActive
                      ? 'bg-[#7F58AF] text-white border border-[#64C5EB]/40'
                      : 'text-slate-300 hover:text-white hover:bg-[#2A1F3D] border border-transparent'
                  }`}
                >
                  <span className="flex items-center gap-2.5 min-w-0">
                    <span
                      className={isActive ? 'text-[#FEB326]' : 'text-[#64C5EB]'}
                    >
                      {item.icon}
                    </span>
                    <span className="truncate">{item.label}</span>
                  </span>
                  <span
                    className={`hidden lg:inline font-mono text-[10px] ${
                      isActive ? 'text-[#FEB326]' : 'text-slate-400'
                    }`}
                  >
                    {item.stageHint}
                  </span>
                </button>
              );
            })}
          </div>
        </nav>
      </div>

      <div className="hidden lg:block px-3.5 py-3 border-t border-[#7F58AF]/20 text-[10px] text-slate-400 font-mono">
        S1 Warehouse · S2 Line · S3 Finished
      </div>
    </aside>
  );
});
