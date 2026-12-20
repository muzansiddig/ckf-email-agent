import React, { useState } from 'react';
import { Building2, Users, Plus, Send, Search } from 'lucide-react';
import { api } from '../lib/api';
import { ContactItem, OrganizationItem } from '../types';

interface CrmPanelProps {
  organizations: OrganizationItem[];
  contacts: ContactItem[];
  onRefresh: () => void;
  onNotify: (msg: string, isError?: boolean) => void;
  onComposeTo: (email: string, name: string, orgName: string) => void;
}

export const CrmPanel: React.FC<CrmPanelProps> = ({
  organizations,
  contacts,
  onRefresh,
  onNotify,
  onComposeTo,
}) => {
  const [subTab, setSubTab] = useState<'organizations' | 'contacts'>('organizations');
  const [search, setSearch] = useState('');
  const [showAddForm, setShowAddForm] = useState(false);

  // Add Org fields
  const [orgName, setOrgName] = useState('');
  const [orgDomain, setOrgDomain] = useState('');
  const [orgCategory, setOrgCategory] = useState('community_partner');
  const [orgNotes, setOrgNotes] = useState('');

  // Add Contact fields
  const [contactEmail, setContactEmail] = useState('');
  const [contactName, setContactName] = useState('');
  const [contactRole, setContactRole] = useState('');
  const [contactOrgId, setContactOrgId] = useState('');

  const filteredOrgs = organizations.filter(
    (o) =>
      o.name.toLowerCase().includes(search.toLowerCase()) ||
      (o.domain ?? '').toLowerCase().includes(search.toLowerCase()) ||
      o.category.toLowerCase().includes(search.toLowerCase())
  );

  const filteredContacts = contacts.filter(
    (c) =>
      c.name.toLowerCase().includes(search.toLowerCase()) ||
      c.email.toLowerCase().includes(search.toLowerCase()) ||
      (c.organization_name ?? '').toLowerCase().includes(search.toLowerCase())
  );

  const handleAddOrg = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.createOrganization({
        name: orgName.trim(),
        domain: orgDomain.trim() || null,
        category: orgCategory,
        notes: orgNotes.trim(),
      });
      setOrgName('');
      setOrgDomain('');
      setOrgNotes('');
      setShowAddForm(false);
      onNotify('Organization saved to CRM.');
      onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleAddContact = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.createContact({
        email: contactEmail.trim(),
        name: contactName.trim(),
        role: contactRole.trim(),
        organization_id: contactOrgId ? Number(contactOrgId) : null,
      });
      setContactEmail('');
      setContactName('');
      setContactRole('');
      setContactOrgId('');
      setShowAddForm(false);
      onNotify('Contact saved to CRM.');
      onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex gap-2 rounded-lg bg-slate-200/70 p-1">
          <button
            onClick={() => {
              setSubTab('organizations');
              setShowAddForm(false);
            }}
            className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium ${
              subTab === 'organizations' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
            }`}
          >
            <Building2 className="h-4 w-4" /> Organizations ({organizations.length})
          </button>
          <button
            onClick={() => {
              setSubTab('contacts');
              setShowAddForm(false);
            }}
            className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium ${
              subTab === 'contacts' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
            }`}
          >
            <Users className="h-4 w-4" /> Contacts ({contacts.length})
          </button>
        </div>

        <div className="flex items-center gap-2">
          <div className="relative">
            <Search className="absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search CRM..."
              className="rounded-lg border border-slate-300 bg-white py-2 pl-9 pr-3 text-sm focus:border-indigo-500 focus:outline-none"
            />
          </div>
          <button
            onClick={() => setShowAddForm(!showAddForm)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-2 text-sm font-medium text-white hover:bg-indigo-700"
          >
            <Plus className="h-4 w-4" /> Add {subTab === 'organizations' ? 'Organization' : 'Contact'}
          </button>
        </div>
      </div>

      {showAddForm && subTab === 'organizations' && (
        <form onSubmit={handleAddOrg} className="grid grid-cols-1 gap-3 rounded-xl border border-indigo-200 bg-white p-4 sm:grid-cols-4">
          <input
            required
            placeholder="Organization Name *"
            value={orgName}
            onChange={(e) => setOrgName(e.target.value)}
            className="rounded-lg border border-slate-300 px-3 py-2 text-sm"
          />
          <input
            placeholder="Domain (e.g. maplearts.ca)"
            value={orgDomain}
            onChange={(e) => setOrgDomain(e.target.value)}
            className="rounded-lg border border-slate-300 px-3 py-2 text-sm"
          />
          <select
            value={orgCategory}
            onChange={(e) => setOrgCategory(e.target.value)}
            className="rounded-lg border border-slate-300 px-3 py-2 text-sm"
          >
            <option value="sponsor">Sponsor</option>
            <option value="community_partner">Community Partner</option>
            <option value="school">School / Camp</option>
            <option value="vendor">Vendor / Exhibitor</option>
            <option value="performer">Performer</option>
            <option value="media">Media / Press</option>
            <option value="general">General</option>
          </select>
          <button type="submit" className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700">
            Save Organization
          </button>
          <input
            placeholder="Notes (optional)"
            value={orgNotes}
            onChange={(e) => setOrgNotes(e.target.value)}
            className="rounded-lg border border-slate-300 px-3 py-2 text-sm sm:col-span-4"
          />
        </form>
      )}

      {showAddForm && subTab === 'contacts' && (
        <form onSubmit={handleAddContact} className="grid grid-cols-1 gap-3 rounded-xl border border-indigo-200 bg-white p-4 sm:grid-cols-5">
          <input
            type="email"
            required
            placeholder="Email *"
            value={contactEmail}
            onChange={(e) => setContactEmail(e.target.value)}
            className="rounded-lg border border-slate-300 px-3 py-2 text-sm"
          />
          <input
            placeholder="Full Name"
            value={contactName}
            onChange={(e) => setContactName(e.target.value)}
            className="rounded-lg border border-slate-300 px-3 py-2 text-sm"
          />
          <input
            placeholder="Role / Title"
            value={contactRole}
            onChange={(e) => setContactRole(e.target.value)}
            className="rounded-lg border border-slate-300 px-3 py-2 text-sm"
          />
          <select
            value={contactOrgId}
            onChange={(e) => setContactOrgId(e.target.value)}
            className="rounded-lg border border-slate-300 px-3 py-2 text-sm"
          >
            <option value="">Auto-detect organization</option>
            {organizations.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </select>
          <button type="submit" className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700">
            Save Contact
          </button>
        </form>
      )}

      {subTab === 'organizations' ? (
        <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-slate-200 bg-slate-50 text-xs uppercase text-slate-500">
              <tr>
                <th className="px-4 py-3">Organization</th>
                <th className="px-4 py-3">Category</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Contacts / Threads</th>
                <th className="px-4 py-3">Notes</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filteredOrgs.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-8 text-center text-slate-500">
                    No organizations in CRM yet. They are automatically created as emails arrive or via "Add Organization".
                  </td>
                </tr>
              ) : (
                filteredOrgs.map((o) => (
                  <tr key={o.id} className="hover:bg-slate-50">
                    <td className="px-4 py-3">
                      <div className="font-semibold text-slate-900">{o.name}</div>
                      {o.domain && <div className="text-xs text-slate-500">{o.domain}</div>}
                    </td>
                    <td className="px-4 py-3">
                      <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-700">
                        {o.category}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <span className="rounded-full bg-indigo-50 px-2.5 py-0.5 text-xs font-medium text-indigo-700">
                        {o.communication_status}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-600">
                      {o.contact_count} contact(s) · {o.thread_count} thread(s)
                    </td>
                    <td className="max-w-xs truncate px-4 py-3 text-xs text-slate-500">{o.notes || '—'}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-slate-200 bg-slate-50 text-xs uppercase text-slate-500">
              <tr>
                <th className="px-4 py-3">Contact</th>
                <th className="px-4 py-3">Organization</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Last Activity</th>
                <th className="px-4 py-3 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filteredContacts.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-8 text-center text-slate-500">
                    No contacts yet.
                  </td>
                </tr>
              ) : (
                filteredContacts.map((c) => (
                  <tr key={c.id} className="hover:bg-slate-50">
                    <td className="px-4 py-3">
                      <div className="font-semibold text-slate-900">{c.name || c.email}</div>
                      <div className="text-xs text-slate-500">
                        {c.email} {c.role ? `· ${c.role}` : ''}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-slate-700">{c.organization_name || '—'}</td>
                    <td className="px-4 py-3">
                      <span className="rounded-full bg-emerald-50 px-2.5 py-0.5 text-xs font-medium text-emerald-700">
                        {c.communication_status}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-500">
                      {c.last_replied_at
                        ? `Replied ${new Date(c.last_replied_at).toLocaleDateString()}`
                        : c.last_contacted_at
                        ? `Contacted ${new Date(c.last_contacted_at).toLocaleDateString()}`
                        : 'No messages yet'}
                    </td>
                    <td className="px-4 py-3 text-right">
                      <button
                        onClick={() => onComposeTo(c.email, c.name, c.organization_name ?? '')}
                        className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-xs font-medium text-indigo-700 hover:bg-indigo-100"
                      >
                        <Send className="h-3 w-3" /> Email
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
