function Get-OrcaCurrentSid {
  [System.Security.Principal.WindowsIdentity]::GetCurrent().User
}

function New-OrcaPrivateSddl($Sid) {
  "O:${Sid}D:P(A;;FA;;;${Sid})"
}

function Assert-OrcaPrivateDacl(
  [System.Security.AccessControl.RawSecurityDescriptor]$Descriptor,
  [System.Security.Principal.SecurityIdentifier]$Sid,
  [string]$Subject
) {
  $flags = [System.Security.AccessControl.ControlFlags]'DiscretionaryAclPresent, DiscretionaryAclProtected'
  $acl = $Descriptor.DiscretionaryAcl
  if ($Descriptor.Owner -ne $Sid -or ($Descriptor.ControlFlags -band $flags) -ne $flags -or
      $null -eq $acl -or $acl.Count -ne 1) {
    throw "$Subject DACL verification failed: expected current owner and one protected ACE"
  }
  $ace = $acl[0]
  if ($ace -isnot [System.Security.AccessControl.CommonAce] -or
      $ace.AceType -ne [System.Security.AccessControl.AceType]::AccessAllowed -or
      $ace.AceFlags -ne [System.Security.AccessControl.AceFlags]::None -or
      $ace.SecurityIdentifier -ne $Sid) {
    throw "$Subject DACL verification failed: expected an explicit allow ACE for the current SID"
  }

  # Map generic rights to the file-object rights used by NPFS and NTFS.
  $mask = $ace.AccessMask
  $mapped = $mask -band 0x0fffffff
  if ($mask -band 0x80000000) { $mapped = $mapped -bor 0x120089 } # GENERIC_READ
  if ($mask -band 0x40000000) { $mapped = $mapped -bor 0x120116 } # GENERIC_WRITE
  if ($mask -band 0x20000000) { $mapped = $mapped -bor 0x1200a0 } # GENERIC_EXECUTE
  if ($mask -band 0x10000000) { $mapped = $mapped -bor 0x1f01ff } # GENERIC_ALL
  if ($mapped -ne 0x1f01ff) { throw "$Subject DACL verification failed: expected FILE_ALL_ACCESS" }
}

function Assert-OrcaRegularStateFile([string]$Path) {
  $excluded = [System.IO.FileAttributes]'Directory, ReparsePoint'
  if ([System.IO.File]::GetAttributes($Path) -band $excluded) {
    throw 'Expected a regular state file'
  }
}

function Assert-OrcaPrivateStateFile([string]$Path, $Sid = (Get-OrcaCurrentSid)) {
  Assert-OrcaRegularStateFile $Path
  $binary = (Get-Acl -LiteralPath $Path).GetSecurityDescriptorBinaryForm()
  $descriptor = [System.Security.AccessControl.RawSecurityDescriptor]::new($binary, 0)
  Assert-OrcaPrivateDacl $descriptor $Sid 'State file'
}

function Protect-OrcaStateFile([string]$Path) {
  Assert-OrcaRegularStateFile $Path
  $sid = Get-OrcaCurrentSid
  $acl = [System.Security.AccessControl.FileSecurity]::new()
  $sections = [System.Security.AccessControl.AccessControlSections]'Owner, Access'
  $acl.SetSecurityDescriptorSddlForm((New-OrcaPrivateSddl $sid), $sections)
  [System.IO.File]::SetAccessControl($Path, $acl)
  Assert-OrcaPrivateStateFile $Path $sid
}

function Initialize-OrcaPipeSecurity {
  if ('OrcaPipeSecurity' -as [type]) { return }
  Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class OrcaPipeSecurity {
  private const int KernelObject = 6;
  private const uint OwnerAndDacl = 0x00000005;
  private const uint ProtectedDacl = 0x80000000;
  private const uint ReadControl = 0x00020000;
  private const uint WriteDac = 0x00040000;
  private const uint WriteOwner = 0x00080000;

  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  private static extern IntPtr CreateFile(string name, uint access, uint share, IntPtr security,
    uint creation, uint flags, IntPtr template);
  [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")] private static extern IntPtr LocalFree(IntPtr memory);
  [DllImport("advapi32.dll")]
  private static extern uint GetSecurityInfo(IntPtr handle, int objectType, uint info,
    out IntPtr owner, IntPtr group, out IntPtr dacl, IntPtr sacl, out IntPtr descriptor);
  [DllImport("advapi32.dll")]
  private static extern uint GetSecurityDescriptorLength(IntPtr descriptor);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  private static extern bool ConvertStringSecurityDescriptorToSecurityDescriptor(string sddl,
    uint revision, out IntPtr descriptor, out uint size);
  [DllImport("advapi32.dll", SetLastError=true)]
  private static extern bool GetSecurityDescriptorOwner(IntPtr descriptor, out IntPtr owner, out bool defaulted);
  [DllImport("advapi32.dll", SetLastError=true)]
  private static extern bool GetSecurityDescriptorDacl(IntPtr descriptor, out bool present,
    out IntPtr dacl, out bool defaulted);
  [DllImport("advapi32.dll")]
  private static extern uint SetSecurityInfo(IntPtr handle, int objectType, uint info,
    IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl);

  public static byte[] Read(string name, string protectionSddl) {
    uint access = ReadControl;
    bool restrict = !String.IsNullOrEmpty(protectionSddl);
    if (restrict) access |= WriteOwner | WriteDac;
    IntPtr handle = CreateFile(name, access, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
    if (handle == new IntPtr(-1)) throw new Win32Exception(Marshal.GetLastWin32Error());
    try {
      if (restrict) Restrict(handle, protectionSddl);
      IntPtr owner, dacl, actual;
      uint error = GetSecurityInfo(handle, KernelObject, OwnerAndDacl,
        out owner, IntPtr.Zero, out dacl, IntPtr.Zero, out actual);
      if (error != 0) throw new Win32Exception((int)error);
      try {
        byte[] binary = new byte[GetSecurityDescriptorLength(actual)];
        Marshal.Copy(actual, binary, 0, binary.Length);
        return binary;
      } finally { LocalFree(actual); }
    } finally { CloseHandle(handle); }
  }

  private static void Restrict(IntPtr handle, string sddl) {
    IntPtr descriptor;
    uint size;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptor(sddl, 1, out descriptor, out size))
      throw new Win32Exception(Marshal.GetLastWin32Error());
    try {
      IntPtr owner, dacl;
      bool present, defaulted;
      if (!GetSecurityDescriptorOwner(descriptor, out owner, out defaulted) ||
          !GetSecurityDescriptorDacl(descriptor, out present, out dacl, out defaulted))
        throw new Win32Exception(Marshal.GetLastWin32Error());
      if (owner == IntPtr.Zero || !present || dacl == IntPtr.Zero)
        throw new InvalidOperationException("Missing owner or DACL");
      uint error = SetSecurityInfo(handle, KernelObject, OwnerAndDacl | ProtectedDacl,
        owner, IntPtr.Zero, dacl, IntPtr.Zero);
      if (error != 0) throw new Win32Exception((int)error);
    } finally { LocalFree(descriptor); }
  }
}
'@
}

function Assert-OrcaPrivatePipe([string]$Path, [switch]$Restrict) {
  Initialize-OrcaPipeSecurity
  $sid = Get-OrcaCurrentSid
  $sddl = if ($Restrict) { New-OrcaPrivateSddl $sid }
  $binary = [OrcaPipeSecurity]::Read($Path, $sddl)
  $descriptor = [System.Security.AccessControl.RawSecurityDescriptor]::new($binary, 0)
  Assert-OrcaPrivateDacl $descriptor $sid 'Named pipe'
}
