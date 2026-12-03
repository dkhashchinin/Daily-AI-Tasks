"""Атрибут файла БД «только чтение» — для реального демо-сбоя шага 3 пайплайна.

На Windows это файловый атрибут FILE_ATTRIBUTE_READONLY (меняется через
SetFileAttributesW из ctypes), на POSIX — право записи (chmod). Состояние
читается из os.stat, поэтому работает и когда файл открыт другими процессами.
"""
import ctypes
import os
import stat as _stat

_IS_WINDOWS = os.name == "nt"

if _IS_WINDOWS:
    _FILE_ATTRIBUTE_READONLY = getattr(_stat, "FILE_ATTRIBUTE_READONLY", 0x1)
    _SetFileAttributes = ctypes.windll.kernel32.SetFileAttributesW


def is_readonly(path) -> bool:
    """Текущее состояние флага «только чтение» у файла."""
    st = os.stat(path)
    if _IS_WINDOWS:
        return bool(st.st_file_attributes & _FILE_ATTRIBUTE_READONLY)
    return not (st.st_mode & _stat.S_IWUSR)


def set_readonly(path, enabled: bool) -> bool:
    """Установить/снять флаг «только чтение». Возвращает состояние после.

    Бросает OSError, если атрибут поменять не удалось (файл залочен и т.п.).
    """
    if _IS_WINDOWS:
        attrs = os.stat(path).st_file_attributes
        new_attrs = (attrs | _FILE_ATTRIBUTE_READONLY) if enabled else (
            attrs & ~_FILE_ATTRIBUTE_READONLY
        )
        if not _SetFileAttributes(str(path), new_attrs):
            raise OSError(f"SetFileAttributesW не сработал (код {ctypes.GetLastError()})")
    else:
        mode = os.stat(path).st_mode
        if enabled:
            os.chmod(path, mode & ~(_stat.S_IWUSR | _stat.S_IWGRP | _stat.S_IWOTH))
        else:
            os.chmod(path, mode | _stat.S_IWUSR)
    return is_readonly(path)
